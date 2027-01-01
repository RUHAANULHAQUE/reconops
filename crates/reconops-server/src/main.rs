//! `reconopsd`: High-TPS Multi-Tenant Payment Reconciliation Server Daemon.
//!
//! Startup Hardening (RFC v2.1 §3.1):
//! - Synchronous `fn main()` (NO `#[tokio::main]`): disables `ptrace` (`PR_SET_DUMPABLE=0`) and
//!   core dumps (`RLIMIT_CORE=0`) and harvests/scrubs secret environment variables
//!   (`RECONOPS_MASTER_KEYS`, `RECONOPS_ED25519_SEED_HEX`, `RECONOPS_API_KEY`) into
//!   `Zeroizing<String>` BEFORE spawning Tokio worker threads.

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
use zeroize::Zeroizing;

fn harden_daemon_linux_process() {
    #[cfg(target_os = "linux")]
    unsafe {
        let _ = libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        let lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        let _ = libc::setrlimit(libc::RLIMIT_CORE, &lim);
    }
}

/// Harvests a secret env var into `Zeroizing<String>` and immediately removes it from the
/// process environment while single-threaded (sound in Rust 2024 Edition).
fn harvest_secret_env_single_threaded(var: &str) -> Option<Zeroizing<String>> {
    let val = std::env::var(var).ok()?;
    // SAFETY: Called synchronously in single-threaded `fn main()` before starting Tokio.
    unsafe {
        std::env::remove_var(var);
    }
    let trimmed = val.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(Zeroizing::new(trimmed))
    }
}

fn main() -> anyhow::Result<()> {
    harden_daemon_linux_process();

    // Harvest & scrub secrets before spawning any threads
    let master_keys_spec = harvest_secret_env_single_threaded("RECONOPS_MASTER_KEYS");
    let ed25519_seed_hex = harvest_secret_env_single_threaded("RECONOPS_ED25519_SEED_HEX");
    let _scrubbed_api_key = harvest_secret_env_single_threaded("RECONOPS_API_KEY");

    let database_url = Zeroizing::new(std::env::var("RECONOPS_DATABASE_URL").unwrap_or_else(|_| {
        "postgres://reconops_app:reconops_app_pw@127.0.0.1:5432/reconops_dev".to_string()
    }));
    let http_addr: SocketAddr = std::env::var("RECONOPS_HTTP_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8080".to_string())
        .parse()?;
    let unix_socket: Option<PathBuf> = std::env::var("RECONOPS_UNIX_SOCKET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    #[cfg(feature = "grpc")]
    let grpc_addr: Option<SocketAddr> = std::env::var("RECONOPS_GRPC_ADDR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.parse())
        .transpose()?;

    let master_keys = match master_keys_spec.as_deref() {
        Some(spec) => MasterKeyRing::from_env_spec(spec)?,
        None => {
            // Deterministic dev key only when RECONOPS_MASTER_KEYS env is not set
            MasterKeyRing::new(1, [0x42u8; 32])
        }
    };

    let signing_key = match ed25519_seed_hex.as_deref() {
        Some(hex_str) => {
            let bytes = Zeroizing::new(hex::decode(hex_str)?);
            let arr: [u8; 32] = bytes.as_slice().try_into().map_err(|_| {
                anyhow::anyhow!("RECONOPS_ED25519_SEED_HEX must be 32 bytes (64 hex chars)")
            })?;
            SigningKey::from_bytes(&arr)
        }
        None => SigningKey::from_bytes(&[0x21u8; 32]),
    };

    drop(master_keys_spec);
    drop(ed25519_seed_hex);
    drop(_scrubbed_api_key);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;

    rt.block_on(async move {
        reconops_sinks::ensure_rustls_ring_provider();
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| "reconopsd=info,reconops_server=info".into()),
            )
            .init();

        let db = MultiTenantDb::connect(database_url.as_str(), 16).await?;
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
    })
}
