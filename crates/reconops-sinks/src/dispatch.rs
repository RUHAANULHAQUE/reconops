//! Active Outbound Discrepancy & Alert Sinks (100% Pure Rust, ring TLS, zero OpenSSL/librdkafka):
//! - Signed Outbound Webhooks (`X-ReconOps-Signature-256` HMAC-SHA256)
//! - Pure-Rust Kafka / Redpanda producer (`rskafka` under `brokers` feature)
//! - Pure-Rust NATS JetStream publisher (`async-nats` under `brokers` feature)
//! - Live Slack Block Kit, Jira REST v3, PagerDuty Events v2, and SMTP (`lettre` rustls-ring)

use reconops_core::{ReconException, diagnose_exception};
use reconops_crypto::hmac_sha256_hex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DispatchError {
    #[error("HTTP transport error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("HTTP sink returned non-success status {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("SMTP dispatch error: {0}")]
    Smtp(String),
    #[error("broker publish error: {0}")]
    Broker(String),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

/// Ensures `rustls` uses the pure-Rust `ring` crypto provider across `reqwest`, `lettre`,
/// `rskafka`, and `async-nats` (zero `aws-lc-sys` / zero OpenSSL).
#[allow(deprecated)]
pub fn ensure_rustls_ring_provider() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Builds a pure-Rust `reqwest::Client` pinned to `rustls` + `ring`.
pub fn build_http_client() -> Result<reqwest::Client, DispatchError> {
    ensure_rustls_ring_provider();
    Ok(reqwest::Client::builder()
        .user_agent("reconops-v2.1/pure-rust")
        .build()?)
}

/// Signed outbound webhook payload + `X-ReconOps-Signature-256` header generator.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedWebhookDelivery {
    pub event_type: String,
    pub payload_json: String,
    pub signature_header: String,
}

pub fn build_signed_webhook(
    secret: &[u8],
    event_type: &str,
    exception: &ReconException,
) -> Result<SignedWebhookDelivery, DispatchError> {
    let report = diagnose_exception(exception);
    let body = serde_json::json!({
        "event": event_type,
        "exception": exception,
        "deterministic_triage": report,
    });
    let payload_json = serde_json::to_string(&body)?;
    let sig = format!("sha256={}", hmac_sha256_hex(secret, payload_json.as_bytes()));
    Ok(SignedWebhookDelivery {
        event_type: event_type.to_string(),
        payload_json,
        signature_header: sig,
    })
}

/// Sends a signed discrepancy webhook over HTTP(S).
pub async fn send_signed_webhook(
    client: &reqwest::Client,
    url: &str,
    secret: &[u8],
    exception: &ReconException,
) -> Result<SignedWebhookDelivery, DispatchError> {
    let delivery = build_signed_webhook(secret, "reconops.exception.detected", exception)?;
    let resp = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("X-ReconOps-Event", &delivery.event_type)
        .header("X-ReconOps-Signature-256", &delivery.signature_header)
        .body(delivery.payload_json.clone())
        .send()
        .await?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(DispatchError::HttpStatus {
            status: status.as_u16(),
            body,
        });
    }
    Ok(delivery)
}

/// Builds a Slack Block Kit JSON payload for a reconciliation exception (zero AI).
pub fn build_slack_payload(exception: &ReconException) -> serde_json::Value {
    let diag = diagnose_exception(exception);
    serde_json::json!({
        "text": format!("[{:?}] {} ({})", exception.severity, diag.root_cause_code, exception.variance_amount),
        "blocks": [
            {
                "type": "header",
                "text": {
                    "type": "plain_text",
                    "text": format!("ReconOps {:?} Alert: {:?}", exception.severity, exception.exception_type)
                }
            },
            {
                "type": "section",
                "text": {
                    "type": "mrkdwn",
                    "text": format!(
                        "*Summary:* {}\n*Expected:* {} | *Actual:* {} | *Variance:* {}\n*Root Cause:* `{}` — {}\n*Action:* {}",
                        exception.summary,
                        exception.expected_amount,
                        exception.actual_amount,
                        exception.variance_amount,
                        diag.root_cause_code,
                        diag.probable_cause,
                        diag.recommended_action
                    )
                }
            }
        ]
    })
}

pub async fn send_slack_alert(
    client: &reqwest::Client,
    webhook_url: &str,
    exception: &ReconException,
) -> Result<(), DispatchError> {
    let payload = build_slack_payload(exception);
    let resp = client.post(webhook_url).json(&payload).send().await?;
    if !resp.status().is_success() {
        return Err(DispatchError::HttpStatus {
            status: resp.status().as_u16(),
            body: resp.text().await.unwrap_or_default(),
        });
    }
    Ok(())
}

/// Builds a Jira REST v3 issue payload for an exception.
pub fn build_jira_issue_payload(project_key: &str, exception: &ReconException) -> serde_json::Value {
    let diag = diagnose_exception(exception);
    serde_json::json!({
        "fields": {
            "project": { "key": project_key },
            "summary": format!("[ReconOps {:?}] {}", exception.severity, exception.summary),
            "issuetype": { "name": "Bug" },
            "description": {
                "type": "doc",
                "version": 1,
                "content": [{
                    "type": "paragraph",
                    "content": [{
                        "type": "text",
                        "text": format!("{}\n\nRecommended Action: {}", diag.gateway_ticket_draft, diag.recommended_action)
                    }]
                }]
            }
        }
    })
}

pub async fn send_jira_issue(
    client: &reqwest::Client,
    jira_api_url: &str,
    basic_auth_b64: &str,
    project_key: &str,
    exception: &ReconException,
) -> Result<(), DispatchError> {
    let payload = build_jira_issue_payload(project_key, exception);
    let resp = client
        .post(jira_api_url)
        .header("Authorization", format!("Basic {basic_auth_b64}"))
        .json(&payload)
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(DispatchError::HttpStatus {
            status: resp.status().as_u16(),
            body: resp.text().await.unwrap_or_default(),
        });
    }
    Ok(())
}

/// Builds a PagerDuty Events API v2 trigger payload.
pub fn build_pagerduty_payload(routing_key: &str, exception: &ReconException) -> serde_json::Value {
    let diag = diagnose_exception(exception);
    let pd_sev = match exception.severity {
        reconops_core::Severity::P0Critical => "critical",
        reconops_core::Severity::P1High => "error",
        reconops_core::Severity::P2Medium => "warning",
        reconops_core::Severity::P3Low => "info",
    };
    serde_json::json!({
        "routing_key": routing_key,
        "event_action": "trigger",
        "dedup_key": exception.id.to_string(),
        "payload": {
            "summary": format!("[{}] {}", diag.root_cause_code, exception.summary),
            "severity": pd_sev,
            "source": "reconopsd-v2.1",
            "custom_details": {
                "order_id": exception.order_id,
                "utr_number": exception.utr_number,
                "variance": exception.variance_amount.format_display(),
                "action": diag.recommended_action
            }
        }
    })
}

pub async fn send_pagerduty_event(
    client: &reqwest::Client,
    routing_key: &str,
    exception: &ReconException,
) -> Result<(), DispatchError> {
    let payload = build_pagerduty_payload(routing_key, exception);
    let resp = client
        .post("https://events.pagerduty.com/v2/enqueue")
        .json(&payload)
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(DispatchError::HttpStatus {
            status: resp.status().as_u16(),
            body: resp.text().await.unwrap_or_default(),
        });
    }
    Ok(())
}

/// Live SMTP discrepancy alert dispatch via pure-Rust `lettre` + `rustls`.
#[derive(Debug, Clone)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub from: String,
    pub to: String,
    pub use_starttls: bool,
}

pub async fn send_smtp_alert(
    cfg: &SmtpConfig,
    exception: &ReconException,
) -> Result<(), DispatchError> {
    use lettre::transport::smtp::authentication::Credentials;
    use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

    ensure_rustls_ring_provider();
    let diag = diagnose_exception(exception);
    let email = Message::builder()
        .from(
            cfg.from
                .parse()
                .map_err(|e| DispatchError::Smtp(format!("invalid from addr: {e}")))?,
        )
        .to(cfg
            .to
            .parse()
            .map_err(|e| DispatchError::Smtp(format!("invalid to addr: {e}")))?)
        .subject(format!(
            "[ReconOps {:?}] {} — {}",
            exception.severity, diag.root_cause_code, exception.summary
        ))
        .body(format!(
            "{}\n\nProbable Cause: {}\nRecommended Action: {}\n",
            diag.gateway_ticket_draft, diag.probable_cause, diag.recommended_action
        ))
        .map_err(|e| DispatchError::Smtp(e.to_string()))?;

    let mut builder = if cfg.use_starttls {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&cfg.host)
            .map_err(|e| DispatchError::Smtp(e.to_string()))?
            .port(cfg.port)
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&cfg.host).port(cfg.port)
    };
    if let (Some(u), Some(p)) = (&cfg.username, &cfg.password) {
        builder = builder.credentials(Credentials::new(u.clone(), p.clone()));
    }
    let mailer = builder.build();
    mailer
        .send(email)
        .await
        .map_err(|e| DispatchError::Smtp(e.to_string()))?;
    Ok(())
}

/// Pure-Rust Kafka / Redpanda discrepancy event publisher using `rskafka` (zero librdkafka).
#[cfg(feature = "brokers")]
pub async fn publish_kafka_exception(
    bootstrap_brokers: Vec<String>,
    topic: &str,
    partition: i32,
    exception: &ReconException,
) -> Result<i64, DispatchError> {
    use rskafka::client::ClientBuilder;
    use rskafka::client::partition::{Compression, UnknownTopicHandling};
    use rskafka::record::Record;
    use std::collections::BTreeMap;

    ensure_rustls_ring_provider();
    let client = ClientBuilder::new(bootstrap_brokers)
        .build()
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;
    let part_client = client
        .partition_client(topic, partition, UnknownTopicHandling::Error)
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;

    let payload = serde_json::to_vec(exception)?;
    let rec = Record {
        key: Some(exception.org_id.as_bytes().to_vec()),
        value: Some(payload),
        headers: BTreeMap::from([(
            "event_type".to_string(),
            b"reconops.exception".to_vec(),
        )]),
        timestamp: chrono::Utc::now(),
    };
    let offsets = part_client
        .produce(vec![rec], Compression::Snappy)
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;
    Ok(offsets.into_iter().next().unwrap_or(0))
}

/// Pure-Rust NATS JetStream discrepancy event publisher using `async-nats`.
#[cfg(feature = "brokers")]
pub async fn publish_nats_exception(
    nats_url: &str,
    subject: &str,
    exception: &ReconException,
) -> Result<(), DispatchError> {
    ensure_rustls_ring_provider();
    let client = async_nats::connect(nats_url)
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;
    let payload = serde_json::to_vec(exception)?;
    client
        .publish(subject.to_string(), payload.into())
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;
    client
        .flush()
        .await
        .map_err(|e| DispatchError::Broker(e.to_string()))?;
    Ok(())
}
