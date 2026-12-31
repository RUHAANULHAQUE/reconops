//! `reconops-server` (`reconopsd`): High-TPS Multi-Tenant Payment Reconciliation Daemon.
//!
//! Features:
//! - Exact PostgreSQL binary `NUMERIC(38,0)` codec & `COPY BINARY -> TEMP _ingest_stage -> UPSERT`
//! - Dual `SHARED_RLS` & `DEDICATED_SCHEMA` (`statement_cache_capacity(0)`) running as `reconops_app`
//! - Leased `AtomicU64` 4D API-key quotas with instant `watch`-channel Refill/Freeze/Revoke
//! - Per-org 64-bit advisory-locked RFC 8785 `TEXT` JCS audit hash chains & chained Ed25519 Merkle checkpoints
//! - Axum HTTP/NDJSON/Webhooks + Linux Unix Domain Socket (`SO_PEERCRED`) + pure-Rust Tonic gRPC
//! - Pure-Rust Kafka (`rskafka`), NATS (`async-nats`), Redis Streams, SFTP (`russh-sftp`), and folder watcher

pub mod api;
pub mod audit_pg;
pub mod connectors;
pub mod grpc;
pub mod numeric_wire;
pub mod quotas;
pub mod tenancy;

use crate::api::{AppState, ConnectionPeerInfo, build_router};
use axum::extract::connect_info::Connected;
use axum::serve::IncomingStream;
use reconops_core::TelemetryTrust;
use std::path::Path;
use tokio::net::{TcpListener, UnixListener};

impl Connected<IncomingStream<'_, UnixListener>> for ConnectionPeerInfo {
    fn connect_info(stream: IncomingStream<'_, UnixListener>) -> Self {
        let cred = stream.io().peer_cred().ok();
        Self {
            peer_uid: cred.map(|c| c.uid()),
            peer_pid: cred.and_then(|c| c.pid().map(|p| p as u32)),
            remote_ip: "unix://local".to_string(),
            trust: TelemetryTrust::VerifiedUnixPeercred,
        }
    }
}

impl Connected<IncomingStream<'_, TcpListener>> for ConnectionPeerInfo {
    fn connect_info(stream: IncomingStream<'_, TcpListener>) -> Self {
        Self {
            peer_uid: None,
            peer_pid: None,
            remote_ip: stream.remote_addr().ip().to_string(),
            trust: TelemetryTrust::UnverifiedClientHmac,
        }
    }
}

/// Serves the Axum HTTP API over a Linux Unix domain socket, reading kernel-verified
/// `SO_PEERCRED` (`uid`, `pid`) on every accepted connection and injecting `VERIFIED_UNIX_PEERCRED`.
pub async fn serve_unix_socket_with_peercred(
    socket_path: &Path,
    state: AppState,
) -> std::io::Result<()> {
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }
    let listener = UnixListener::bind(socket_path)?;
    let app = build_router(state);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<ConnectionPeerInfo>(),
    )
    .await
}

/// Serves the Axum HTTP API over TCP, injecting `UNVERIFIED_CLIENT_HMAC` + peer IP provenance.
pub async fn serve_tcp_http(listener: TcpListener, state: AppState) -> std::io::Result<()> {
    let app = build_router(state);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<ConnectionPeerInfo>(),
    )
    .await
}
