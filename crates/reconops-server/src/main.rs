//! `reconopsd`: High-TPS Multi-Tenant Payment Reconciliation Server Daemon.

use ed25519_dalek::SigningKey;
use reconops_crypto::MasterKeyRing;
use reconops_server::api::AppState;
use reconops_server::quotas::{LeaseChunkSizes, QuotaLeaseManager};
use reconops_server::tenancy::MultiTenantDb;
use reconops_server::{serve_tcp_http, serve_unix_socket_with_peercred};
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio::net::TcpListener;
use tracing::info;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    reconops_sinks::ensure_rustls_ring_provider();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "reconopsd=info,reconops_server=info".into()),
        )
        .init();

    let database_url = std::env::var("RECONOPS_DATABASE_URL").unwrap_or_else(|_| {
        "postgres://reconops_app:reconops_app_pw@127.0.0.1:5432/reconops_dev".to_string()
    });
    let http_addr: SocketAddr = std::env::var("RECONOPS_HTTP_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8080".to_string())
        .parse()?;
    let unix_socket: Option<PathBuf> = std::env::var("RECONOPS_UNIX_SOCKET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let grpc_addr: Option<SocketAddr> = std::env::var("RECONOPS_GRPC_ADDR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.parse())
        .transpose()?;

    let master_keys = match std::env::var("RECONOPS_MASTER_KEYS") {
        Ok(spec) if !spec.trim().is_empty() => MasterKeyRing::from_env_spec(&spec)?,
        _ => {
            // Deterministic dev key only when env not set
            MasterKeyRing::new(1, [0x42u8; 32])
        }
    };

    let signing_key = match std::env::var("RECONOPS_ED25519_SEED_HEX") {
        Ok(hex_str) if !hex_str.trim().is_empty() => {
            let bytes = hex::decode(hex_str.trim())?;
            let arr: [u8; 32] = bytes
                .try_into()
                .map_err(|_| anyhow::anyhow!("RECONOPS_ED25519_SEED_HEX must be 32 bytes (64 hex chars)"))?;
            SigningKey::from_bytes(&arr)
        }
        _ => SigningKey::from_bytes(&[0x21u8; 32]),
    };

    let db = MultiTenantDb::connect(&database_url, 16).await?;
    let quotas = QuotaLeaseManager::new(LeaseChunkSizes::default());
    let state = AppState::new(db, quotas.clone(), master_keys, signing_key);

    if let Some(sock) = unix_socket {
        let sock_state = state.clone();
        info!(socket = %sock.display(), "starting reconopsd Unix domain socket listener (SO_PEERCRED verified)");
        tokio::spawn(async move {
            if let Err(e) = serve_unix_socket_with_peercred(&sock, sock_state).await {
                tracing::error!(error = %e, "Unix domain socket listener failed");
            }
        });
    }

    #[cfg(feature = "grpc")]
    if let Some(gaddr) = grpc_addr {
        let gstate = state.clone();
        info!(addr = %gaddr, "starting reconopsd Tonic gRPC server");
        tokio::spawn(async move {
            let svc = reconops_server::grpc::service::ReconOpsGrpcService { state: gstate };
            if let Err(e) = tonic::transport::Server::builder()
                .add_service(svc.into_server())
                .serve(gaddr)
                .await
            {
                tracing::error!(error = %e, "gRPC server failed");
            }
        });
    }

    let listener = TcpListener::bind(http_addr).await?;
    info!(addr = %http_addr, "reconopsd v2.1 listening on TCP HTTP");

    let shutdown_quotas = quotas.clone();
    let shutdown_pool = state.db.shared_pool.clone();

    tokio::select! {
        res = serve_tcp_http(listener, state) => {
            res?;
        }
        _ = tokio::signal::ctrl_c() => {
            info!("SIGINT received; flushing leased 4D quotas back to PostgreSQL...");
            let _ = shutdown_quotas.flush_all(&shutdown_pool).await;
        }
    }

    Ok(())
}
