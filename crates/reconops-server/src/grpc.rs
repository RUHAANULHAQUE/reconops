//! Pure-Rust Tonic gRPC server (`protox`-compiled `reconops.v2.ReconOpsEngine`).

#[cfg(feature = "grpc")]
pub mod proto {
    tonic::include_proto!("reconops.v2");
}

#[cfg(feature = "grpc")]
pub mod service {
    use super::proto::recon_ops_engine_server::{ReconOpsEngine, ReconOpsEngineServer};
    use super::proto::{
        HealthRequest, HealthResponse, IngestBatchRequest, IngestBatchResponse, OlapSqlRequest,
        OlapSqlResponse, VerifyAuditRequest, VerifyAuditResponse,
    };
    use crate::api::{AppState, ConnectionPeerInfo, authenticate_request};
    use crate::audit_pg::{load_and_verify_audit_chain, load_and_verify_merkle_checkpoints};
    use crate::numeric_wire::copy_binary_upsert_pg_settlements;
    use crate::tenancy::MultiTenantDb;
    use axum::http::{HeaderMap, HeaderName, HeaderValue};
    use chrono::NaiveDate;
    use reconops_core::{
        CurrencyCode, DisputeTrack, GatewayId, GatewaySettlement, MoneyI128, PaymentRail,
        QuotaDimension, RefundTrack, SettlementEntryKind,
    };
    use std::collections::BTreeMap;
    use tonic::{Request, Response, Status};
    use uuid::Uuid;

    pub struct ReconOpsGrpcService {
        pub state: AppState,
    }

    impl ReconOpsGrpcService {
        pub fn into_server(self) -> ReconOpsEngineServer<Self> {
            ReconOpsEngineServer::new(self)
        }
    }

    fn metadata_to_headers(req: &tonic::metadata::MetadataMap) -> HeaderMap {
        let mut map = HeaderMap::new();
        for kv in req.iter() {
            if let tonic::metadata::KeyAndValueRef::Ascii(k, v) = kv
                && let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                )
            {
                map.insert(hn, hv);
            }
        }
        map
    }

    #[tonic::async_trait]
    impl ReconOpsEngine for ReconOpsGrpcService {
        async fn health(
            &self,
            _request: Request<HealthRequest>,
        ) -> Result<Response<HealthResponse>, Status> {
            Ok(Response::new(HealthResponse {
                status: "ok".to_string(),
                version: "2.1.0".to_string(),
                telemetry_trust: "UNVERIFIED_CLIENT_HMAC".to_string(),
            }))
        }

        async fn ingest_batch(
            &self,
            request: Request<IngestBatchRequest>,
        ) -> Result<Response<IngestBatchResponse>, Status> {
            let headers = metadata_to_headers(request.metadata());
            let caller = authenticate_request(
                &self.state,
                "POST",
                "/reconops.v2.ReconOpsEngine/IngestBatch",
                &headers,
                &ConnectionPeerInfo::default(),
            )
            .await
            .map_err(|e| Status::unauthenticated(e.message))?;

            let req = request.into_inner();
            let mut entries = Vec::with_capacity(req.settlements.len());
            let mut dlq_count = 0u64;

            for s in req.settlements {
                let ccy = CurrencyCode::from_iso(&s.currency).unwrap_or(CurrencyCode::INR);
                let parse_i128 = |raw: &str| raw.trim().parse::<i128>();
                let Ok(gross) = parse_i128(&s.gross_minor_i128) else {
                    dlq_count += 1;
                    continue;
                };
                let Ok(fee) = parse_i128(&s.fee_minor_i128) else {
                    dlq_count += 1;
                    continue;
                };
                let Ok(tax) = parse_i128(&s.tax_minor_i128) else {
                    dlq_count += 1;
                    continue;
                };
                let Ok(tds) = parse_i128(&s.tds_minor_i128) else {
                    dlq_count += 1;
                    continue;
                };
                let Ok(net) = parse_i128(&s.net_minor_i128) else {
                    dlq_count += 1;
                    continue;
                };
                let Ok(settled_date) = NaiveDate::parse_from_str(&s.settled_date, "%Y-%m-%d") else {
                    dlq_count += 1;
                    continue;
                };

                entries.push(GatewaySettlement {
                    id: s.id,
                    org_id: caller.tenant.org_id,
                    gateway: GatewayId::parse(&s.gateway),
                    order_id: if s.order_id.is_empty() { None } else { Some(s.order_id) },
                    pg_payment_id: if s.pg_payment_id.is_empty() { None } else { Some(s.pg_payment_id) },
                    pg_settlement_id: None,
                    rrn: None,
                    utr_number: if s.utr_number.is_empty() { None } else { Some(s.utr_number) },
                    entry_kind: SettlementEntryKind::parse(&s.entry_kind),
                    payment_rail: PaymentRail::parse(&s.payment_rail),
                    card_network: None,
                    gross_amount: MoneyI128::new(gross, ccy),
                    fee_amount: MoneyI128::new(fee, ccy),
                    tax_amount: MoneyI128::new(tax, ccy),
                    tds_amount: MoneyI128::new(tds, ccy),
                    net_amount: MoneyI128::new(net, ccy),
                    fx_leg: None,
                    settled_date,
                    settled_at: None,
                    refund_track: RefundTrack::None,
                    dispute_track: DisputeTrack::None,
                    is_carry_forward_negative: false,
                    metadata: BTreeMap::new(),
                });
            }

            self.state
                .quotas
                .consume(
                    &self.state.db.shared_pool,
                    caller.tenant.org_id,
                    caller.key_id,
                    QuotaDimension::RowsIngested,
                    entries.len() as u64,
                )
                .await
                .map_err(|e| Status::resource_exhausted(e.to_string()))?;

            let mut client = self
                .state
                .db
                .connect_tokio_postgres()
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            let tx = client
                .transaction()
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            MultiTenantDb::scope_tokio_pg_tx(&tx, &caller.tenant)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            let ingested = copy_binary_upsert_pg_settlements(&tx, &entries)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| Status::internal(e.to_string()))?;

            Ok(Response::new(IngestBatchResponse {
                ingested_count: ingested,
                dlq_count,
                lineage_node_id: Uuid::now_v7().to_string(),
            }))
        }

        async fn query_olap(
            &self,
            request: Request<OlapSqlRequest>,
        ) -> Result<Response<OlapSqlResponse>, Status> {
            let headers = metadata_to_headers(request.metadata());
            let caller = authenticate_request(
                &self.state,
                "POST",
                "/reconops.v2.ReconOpsEngine/QueryOlap",
                &headers,
                &ConnectionPeerInfo::default(),
            )
            .await
            .map_err(|e| Status::unauthenticated(e.message))?;
            let sql = request.into_inner().sql;

            #[cfg(feature = "olap-polars")]
            {
                let result = crate::api::execute_tenant_olap_query(&self.state, &caller, &sql)
                    .await
                    .map_err(|e| match e.status {
                        axum::http::StatusCode::BAD_REQUEST => Status::invalid_argument(e.message),
                        axum::http::StatusCode::TOO_MANY_REQUESTS => {
                            Status::resource_exhausted(e.message)
                        }
                        axum::http::StatusCode::FORBIDDEN => Status::permission_denied(e.message),
                        axum::http::StatusCode::UNAUTHORIZED => Status::unauthenticated(e.message),
                        _ => Status::internal(e.message),
                    })?;

                let mut rows_json = Vec::with_capacity(result.rows.len());
                for row in &result.rows {
                    let encoded = serde_json::to_string(row)
                        .map_err(|e| Status::internal(e.to_string()))?;
                    rows_json.push(encoded);
                }

                Ok(Response::new(OlapSqlResponse {
                    columns: result.columns,
                    rows_json,
                    post_rls_rows_scanned: result.post_rls_rows_scanned,
                    quota_rows_read_cost: result.quota_rows_read_cost,
                }))
            }

            #[cfg(not(feature = "olap-polars"))]
            {
                let _ = (caller, sql);
                Err(Status::unimplemented(
                    "reconopsd compiled without olap-polars feature",
                ))
            }
        }

        async fn verify_audit(
            &self,
            request: Request<VerifyAuditRequest>,
        ) -> Result<Response<VerifyAuditResponse>, Status> {
            let headers = metadata_to_headers(request.metadata());
            let caller = authenticate_request(
                &self.state,
                "POST",
                "/reconops.v2.ReconOpsEngine/VerifyAudit",
                &headers,
                &ConnectionPeerInfo::default(),
            )
            .await
            .map_err(|e| Status::unauthenticated(e.message))?;
            let mut tx = self
                .state
                .db
                .begin_tenant_tx(&caller.tenant)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            let (recs, ver) = load_and_verify_audit_chain(&mut tx, caller.tenant.org_id)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            let ckpts = load_and_verify_merkle_checkpoints(
                &mut tx,
                caller.tenant.org_id,
                Some(&self.state.signing_key.verifying_key()),
            )
            .await
            .map_err(|e| Status::internal(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            let tip_hash = recs
                .last()
                .map(|r| r.entry_hash.clone())
                .unwrap_or_else(|| reconops_crypto::GENESIS_PREV_HASH.to_string());
            Ok(Response::new(VerifyAuditResponse {
                chain_valid: ver.valid,
                checked_records: ver.checked as u64,
                tip_hash,
                verified_checkpoints: ckpts.len() as u64,
            }))
        }
    }
}
