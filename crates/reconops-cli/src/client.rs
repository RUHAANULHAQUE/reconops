//! Connected Client–Server transport for `reconops` CLI & TUI.
//!
//! Supports BOTH:
//! - Local Linux Unix domain socket (`unix:///path/to/reconopsd.sock`) verified by kernel `SO_PEERCRED`
//! - Remote TCP HTTP/HTTPS (`http://...` / `https://...`) with HMAC-signed client telemetry headers

use crate::security::local_host_identity;
use chrono::Utc;
use reconops_crypto::sign_client_telemetry_hmac;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use zeroize::Zeroizing;

pub struct ServerClient {
    pub endpoint: String,
    api_key: Zeroizing<String>,
    http: reqwest::Client,
}

impl ServerClient {
    pub fn new(endpoint: String, api_key: Zeroizing<String>) -> anyhow::Result<Self> {
        let http = reconops_sinks::build_http_client()?;
        Ok(Self {
            endpoint,
            api_key,
            http,
        })
    }

    /// Sends a GET request to `path` (e.g. `/v2/whoami` or `/v2/audit/verify`).
    pub async fn get_json(&self, path: &str) -> anyhow::Result<serde_json::Value> {
        if let Some(sock_path) = self.endpoint.strip_prefix("unix://") {
            return self.unix_http_request("GET", sock_path, path, None).await;
        }
        let (uid, pid, user, host) = local_host_identity();
        let ts_unix = Utc::now().timestamp();
        let tel_jcs = reconops_crypto::JcsValue::Object(vec![
            ("hostname".into(), reconops_crypto::JcsValue::Str(host.clone())),
            ("linux_uid".into(), reconops_crypto::JcsValue::SafeInt(i64::from(uid))),
            ("os_user".into(), reconops_crypto::JcsValue::Str(user.clone())),
            ("pid".into(), reconops_crypto::JcsValue::SafeInt(i64::from(pid))),
        ])
        .to_jcs_string()?;
        let sig = sign_client_telemetry_hmac(self.api_key.as_str(), "GET", path, ts_unix, &tel_jcs);
        let url = format!("{}{}", self.endpoint.trim_end_matches('/'), path);
        let resp = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.api_key.as_str()))
            .header("X-ReconOps-Uid", uid.to_string())
            .header("X-ReconOps-Pid", pid.to_string())
            .header("X-ReconOps-User", &user)
            .header("X-ReconOps-Host", &host)
            .header("X-ReconOps-Ts", ts_unix.to_string())
            .header("X-ReconOps-Telemetry-Jcs", &tel_jcs)
            .header("X-ReconOps-Telemetry-Sig", &sig)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("server returned HTTP {status}: {text}");
        }
        Ok(serde_json::from_str(&text)?)
    }

    /// Sends a POST JSON request to `path` (e.g. `/v2/olap/sql`, `/v2/ingest/settlements`).
    pub async fn post_json(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        if let Some(sock_path) = self.endpoint.strip_prefix("unix://") {
            let payload = serde_json::to_string(body)?;
            return self
                .unix_http_request("POST", sock_path, path, Some(&payload))
                .await;
        }
        let (uid, pid, user, host) = local_host_identity();
        let ts_unix = Utc::now().timestamp();
        let tel_jcs = reconops_crypto::JcsValue::Object(vec![
            ("hostname".into(), reconops_crypto::JcsValue::Str(host.clone())),
            ("linux_uid".into(), reconops_crypto::JcsValue::SafeInt(i64::from(uid))),
            ("os_user".into(), reconops_crypto::JcsValue::Str(user.clone())),
            ("pid".into(), reconops_crypto::JcsValue::SafeInt(i64::from(pid))),
        ])
        .to_jcs_string()?;
        let sig = sign_client_telemetry_hmac(self.api_key.as_str(), "POST", path, ts_unix, &tel_jcs);
        let url = format!("{}{}", self.endpoint.trim_end_matches('/'), path);
        let resp = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.api_key.as_str()))
            .header("X-ReconOps-Uid", uid.to_string())
            .header("X-ReconOps-Pid", pid.to_string())
            .header("X-ReconOps-User", &user)
            .header("X-ReconOps-Host", &host)
            .header("X-ReconOps-Ts", ts_unix.to_string())
            .header("X-ReconOps-Telemetry-Jcs", &tel_jcs)
            .header("X-ReconOps-Telemetry-Sig", &sig)
            .json(body)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            anyhow::bail!("server returned HTTP {status}: {text}");
        }
        Ok(serde_json::from_str(&text)?)
    }

    async fn unix_http_request(
        &self,
        method: &str,
        sock_path: &str,
        path: &str,
        json_body: Option<&str>,
    ) -> anyhow::Result<serde_json::Value> {
        let mut stream = UnixStream::connect(Path::new(sock_path)).await?;
        let (uid, pid, user, host) = local_host_identity();
        let body = json_body.unwrap_or("");
        let req = format!(
            "{method} {path} HTTP/1.1\r\n\
             Host: localhost\r\n\
             Authorization: Bearer {}\r\n\
             X-ReconOps-Uid: {uid}\r\n\
             X-ReconOps-Pid: {pid}\r\n\
             X-ReconOps-User: {user}\r\n\
             X-ReconOps-Host: {host}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n\
             {body}",
            self.api_key.as_str(),
            body.len()
        );
        stream.write_all(req.as_bytes()).await?;
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await?;
        let raw = String::from_utf8_lossy(&buf);
        let Some((head, payload)) = raw.split_once("\r\n\r\n") else {
            anyhow::bail!("malformed HTTP response over Unix socket");
        };
        let status_line = head.lines().next().unwrap_or("");
        if !status_line.contains(" 200 ") {
            anyhow::bail!("unix server error ({status_line}): {payload}");
        }
        Ok(serde_json::from_str(payload.trim())?)
    }
}
