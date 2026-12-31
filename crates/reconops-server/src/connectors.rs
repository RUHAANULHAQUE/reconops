//! 100% Pure-Rust Streaming Ingestion Connectors (zero `librdkafka-dev`, zero `libssh2-1-dev`):
//! - Kafka / Redpanda consumer (`rskafka` under `brokers` feature)
//! - NATS JetStream consumer (`async-nats` under `brokers` feature)
//! - Redis Streams consumer (`redis` under `brokers` feature)
//! - SFTP settlement polling (`russh` + `russh-sftp` under `sftp` feature)
//! - Local watched-folder / directory poller (`notify`)

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use thiserror::Error;
use tokio::sync::mpsc;

#[derive(Debug, Error)]
pub enum ConnectorError {
    #[error("connector I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("file watcher error: {0}")]
    Watch(String),
    #[error("broker error: {0}")]
    Broker(String),
    #[error("SFTP error: {0}")]
    Sftp(String),
}

/// Watches a local settlement drop directory (`notify`) and emits newly written file paths
/// (`.csv`, `.xlsx`, `.mt940`, `.xml`, `.jsonl`, `.parquet`) over an async Tokio channel.
pub fn spawn_watched_directory(
    dir: &Path,
) -> Result<(RecommendedWatcher, mpsc::Receiver<PathBuf>), ConnectorError> {
    let (tx, rx) = mpsc::channel(256);
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            for path in event.paths {
                if path.is_file() {
                    let _ = tx.try_send(path);
                }
            }
        }
    })
    .map_err(|e| ConnectorError::Watch(e.to_string()))?;

    watcher
        .watch(dir, RecursiveMode::NonRecursive)
        .map_err(|e| ConnectorError::Watch(e.to_string()))?;
    Ok((watcher, rx))
}

/// Pure-Rust Kafka/Redpanda single-partition batch fetcher via `rskafka`.
#[cfg(feature = "brokers")]
pub async fn fetch_kafka_batch(
    brokers: Vec<String>,
    topic: &str,
    partition: i32,
    start_offset: i64,
    max_bytes: i32,
) -> Result<(Vec<Vec<u8>>, i64), ConnectorError> {
    use rskafka::client::ClientBuilder;
    use rskafka::client::partition::UnknownTopicHandling;

    reconops_sinks::ensure_rustls_ring_provider();
    let client = ClientBuilder::new(brokers)
        .build()
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;
    let part = client
        .partition_client(topic, partition, UnknownTopicHandling::Error)
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;
    let (records, high_watermark) = part
        .fetch_records(start_offset, 1..max_bytes.max(1024), 1_000)
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;
    let payloads = records
        .into_iter()
        .filter_map(|r| r.record.value)
        .collect();
    Ok((payloads, high_watermark))
}

/// Pure-Rust NATS JetStream subject pull helper via `async-nats`.
#[cfg(feature = "brokers")]
pub async fn connect_nats_subscriber(
    nats_url: &str,
    subject: &str,
) -> Result<async_nats::Subscriber, ConnectorError> {
    reconops_sinks::ensure_rustls_ring_provider();
    let client = async_nats::connect(nats_url)
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;
    client
        .subscribe(subject.to_string())
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))
}

/// Pure-Rust Redis Streams `XREAD` connector via `redis` crate.
#[cfg(feature = "brokers")]
pub async fn read_redis_stream_batch(
    redis_url: &str,
    stream_key: &str,
    last_id: &str,
    count: usize,
) -> Result<Vec<(String, Vec<(String, String)>)>, ConnectorError> {
    use redis::AsyncCommands;
    use redis::streams::{StreamReadOptions, StreamReadReply};

    reconops_sinks::ensure_rustls_ring_provider();
    let client = redis::Client::open(redis_url)
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;
    let mut conn = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;

    let opts = StreamReadOptions::default().count(count);
    let reply: StreamReadReply = conn
        .xread_options(&[stream_key], &[last_id], &opts)
        .await
        .map_err(|e| ConnectorError::Broker(e.to_string()))?;

    let mut out = Vec::new();
    for key in reply.keys {
        for id in key.ids {
            let mut fields = Vec::new();
            for (k, v) in id.map {
                if let Ok(s) = redis::from_redis_value::<String>(v) {
                    fields.push((k, s));
                }
            }
            out.push((id.id, fields));
        }
    }
    Ok(out)
}

/// Pure-Rust SFTP settlement file poller using `russh` + `russh-sftp` (zero `libssh2-1-dev`).
#[cfg(feature = "sftp")]
pub mod sftp_poller {
    use super::*;
    use std::sync::Arc;

    #[derive(Debug, Clone)]
    pub struct SftpTarget {
        pub host: String,
        pub port: u16,
        pub username: String,
        pub password: String,
        pub remote_dir: String,
    }

    struct ReconSshHandler;

    impl russh::client::Handler for ReconSshHandler {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _server_public_key: &russh::keys::PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            // Production deployments should pin host keys via known_hosts verification.
            Ok(true)
        }
    }

    /// Lists and downloads all regular files from `target.remote_dir` via pure-Rust SSH/SFTP.
    pub async fn poll_sftp_directory(
        target: &SftpTarget,
    ) -> Result<Vec<(String, Vec<u8>)>, ConnectorError> {
        let config = Arc::new(russh::client::Config::default());
        let mut session = russh::client::connect(
            config,
            (target.host.as_str(), target.port),
            ReconSshHandler,
        )
        .await
        .map_err(|e| ConnectorError::Sftp(e.to_string()))?;

        let auth_res = session
            .authenticate_password(&target.username, &target.password)
            .await
            .map_err(|e| ConnectorError::Sftp(e.to_string()))?;
        if !auth_res.success() {
            return Err(ConnectorError::Sftp("SFTP password authentication failed".into()));
        }

        let channel = session
            .channel_open_session()
            .await
            .map_err(|e| ConnectorError::Sftp(e.to_string()))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| ConnectorError::Sftp(e.to_string()))?;

        let sftp = russh_sftp::client::SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| ConnectorError::Sftp(e.to_string()))?;

        let entries = sftp
            .read_dir(&target.remote_dir)
            .await
            .map_err(|e| ConnectorError::Sftp(e.to_string()))?;

        let mut downloaded = Vec::new();
        for entry in entries {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            if entry.file_type().is_file() {
                let remote_path = format!("{}/{}", target.remote_dir.trim_end_matches('/'), name);
                let data = sftp
                    .read(&remote_path)
                    .await
                    .map_err(|e| ConnectorError::Sftp(e.to_string()))?;
                downloaded.push((name, data));
            }
        }
        Ok(downloaded)
    }
}
