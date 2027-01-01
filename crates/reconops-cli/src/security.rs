//! Multi-User Shared Linux Data Hygiene & Process Hardening for `reconops` (RFC v2.1 §3.1):
//! - Synchronous `prctl(PR_SET_DUMPABLE, 0)` and `setrlimit(RLIMIT_CORE, 0)` before spawning threads.
//! - Pre-Clap scan of `args_os()` hard-rejecting `--api-key`, `--token`, `--secret`, `-k` (exit 2).
//! - Single-threaded harvest of `RECONOPS_API_KEY` into `Zeroizing<String>` followed by
//!   `unsafe { std::env::remove_var("RECONOPS_API_KEY") }` BEFORE starting Tokio/Rayon!
//! - Strict `0600` credential file verification (`uid == geteuid()` and `(mode & 0o077) == 0`).

use std::ffi::OsString;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::FromRawFd;
use std::path::{Path, PathBuf};
use thiserror::Error;
use zeroize::Zeroizing;

#[derive(Debug, Error)]
pub enum SecurityError {
    #[error("forbidden secret CLI flag '{0}': passing secrets on argv leaks them to ps/procfs. Use a 0600 credentials file (~/.config/reconops/credentials), RECONOPS_API_KEY_FD, stdin, or RECONOPS_API_KEY env.")]
    ForbiddenCliSecretFlag(String),
    #[error("credentials file '{path}' has unsafe permissions 0o{mode:o} (must be 0600 / no group or world access)")]
    UnsafeCredentialPermissions { path: String, mode: u32 },
    #[error("credentials file '{path}' is owned by uid {file_uid}, expected current euid {expected_uid}")]
    WrongCredentialOwner {
        path: String,
        file_uid: u32,
        expected_uid: u32,
    },
    #[error("credentials I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("no API key provided (check 0600 credentials file, RECONOPS_API_KEY_FD, or env)")]
    MissingApiKey,
}

/// Disables Linux `ptrace` attachment (`PR_SET_DUMPABLE = 0`) and crash core dumps (`RLIMIT_CORE = 0`)
/// so decrypted ledger memory cannot be read by other processes or dumped to disk on panic/SIGSEGV.
pub fn harden_linux_process() {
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

/// Pre-Clap argv scan: hard-rejects any attempt to pass API keys, tokens, or secrets via CLI flags.
pub fn reject_cli_secret_flags(args: &[OsString]) -> Result<(), SecurityError> {
    for arg in args.iter().skip(1) {
        let s = arg.to_string_lossy();
        let lower = s.to_ascii_lowercase();
        let is_forbidden = lower == "--api-key"
            || lower.starts_with("--api-key=")
            || lower == "--token"
            || lower.starts_with("--token=")
            || lower == "--secret"
            || lower.starts_with("--secret=")
            || lower == "-k";
        if is_forbidden {
            return Err(SecurityError::ForbiddenCliSecretFlag(s.to_string()));
        }
    }
    Ok(())
}

/// Harvests `RECONOPS_API_KEY` into `Zeroizing<String>` and immediately unsets it from process env.
///
/// # Safety
/// MUST be called synchronously at the start of `fn main()` BEFORE spawning Tokio, Rayon, or any
/// background threads (required for soundness in Rust 2024 Edition).
pub fn harvest_env_api_key_single_threaded() -> Option<Zeroizing<String>> {
    let val = std::env::var("RECONOPS_API_KEY").ok()?;
    // SAFETY: Invoked synchronously in single-threaded `fn main()` before any thread spawn.
    unsafe {
        std::env::remove_var("RECONOPS_API_KEY");
    }
    let trimmed = val.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(Zeroizing::new(trimmed))
    }
}

/// Verifies that `path` is owned by the current effective UID and has ZERO group/world permission bits
/// (`(mode & 0o077) == 0`, i.e., `0600` or `0400`).
pub fn verify_0600_credential_file(path: &Path) -> Result<(), SecurityError> {
    let meta = std::fs::metadata(path)?;
    let expected_uid = unsafe { libc::geteuid() };
    let file_uid = meta.uid();
    if file_uid != expected_uid {
        return Err(SecurityError::WrongCredentialOwner {
            path: path.display().to_string(),
            file_uid,
            expected_uid,
        });
    }
    let perm_bits = meta.mode() & 0o777;
    if (perm_bits & 0o077) != 0 {
        return Err(SecurityError::UnsafeCredentialPermissions {
            path: path.display().to_string(),
            mode: perm_bits,
        });
    }
    Ok(())
}

/// Reads an API key from a strictly `0600`-verified credentials file (supports `RECONOPS_API_KEY=...`
/// or bare single-line token).
pub fn read_0600_credential_file(path: &Path) -> Result<Zeroizing<String>, SecurityError> {
    verify_0600_credential_file(path)?;
    let raw = Zeroizing::new(std::fs::read_to_string(path)?);
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(v) = trimmed.strip_prefix("RECONOPS_API_KEY=") {
            let clean = v.trim().trim_matches('"').to_string();
            if !clean.is_empty() {
                return Ok(Zeroizing::new(clean));
            }
        } else if !trimmed.contains('=') {
            return Ok(Zeroizing::new(trimmed.to_string()));
        }
    }
    Err(SecurityError::MissingApiKey)
}

/// Default credentials file path: `~/.config/reconops/credentials`.
pub fn default_credentials_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config/reconops/credentials"))
}

/// Resolves an API key securely from (in priority order):
/// 1. `RECONOPS_API_KEY_FD` file descriptor
/// 2. Explicit `--credentials-stdin` (read once from stdin into `Zeroizing<String>`)
/// 3. Explicit `--credentials-file` (`0600` verified)
/// 4. Harvested `RECONOPS_API_KEY` env (already cleared from env)
/// 5. Default `~/.config/reconops/credentials` (`0600` verified if present)
pub fn resolve_api_key(
    credentials_file: Option<&Path>,
    read_stdin: bool,
    harvested_env: Option<Zeroizing<String>>,
) -> Result<Zeroizing<String>, SecurityError> {
    if let Ok(fd_str) = std::env::var("RECONOPS_API_KEY_FD")
        && let Ok(fd) = fd_str.trim().parse::<i32>()
        && fd >= 0
    {
        let mut f = unsafe { std::fs::File::from_raw_fd(fd) };
        let mut buf = Zeroizing::new(String::new());
        let _ = f.read_to_string(&mut buf);
        std::mem::forget(f);
        let t = buf.trim().to_string();
        if !t.is_empty() {
            return Ok(Zeroizing::new(t));
        }
    }

    if read_stdin {
        let mut buf = Zeroizing::new(String::new());
        std::io::stdin().read_to_string(&mut buf)?;
        let line = buf
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(|l| l.strip_prefix("RECONOPS_API_KEY=").unwrap_or(l).trim().trim_matches('"'))
            .unwrap_or("");
        if line.is_empty() {
            return Err(SecurityError::MissingApiKey);
        }
        return Ok(Zeroizing::new(line.to_string()));
    }

    if let Some(path) = credentials_file {
        return read_0600_credential_file(path);
    }
    if let Some(env_key) = harvested_env {
        return Ok(env_key);
    }
    if let Some(def_path) = default_credentials_path()
        && def_path.exists()
    {
        return read_0600_credential_file(&def_path);
    }
    Err(SecurityError::MissingApiKey)
}

/// Collects local Linux host identity metadata for client telemetry headers.
pub fn local_host_identity() -> (u32, u32, String, String) {
    let uid = unsafe { libc::geteuid() };
    let pid = std::process::id();
    let user = std::env::var("USER").unwrap_or_else(|_| format!("uid:{uid}"));
    let host = std::fs::read_to_string("/etc/hostname")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "localhost".to_string());
    (uid, pid, user, host)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn rejects_secret_cli_flags_and_0644_credential_files() {
        let bad_args = vec![
            OsString::from("reconops"),
            OsString::from("connect"),
            OsString::from("--api-key=rk_secret"),
        ];
        assert!(matches!(
            reject_cli_secret_flags(&bad_args),
            Err(SecurityError::ForbiddenCliSecretFlag(_))
        ));

        let tmp = std::env::temp_dir().join(format!("reconops_cred_{}.txt", uuid::Uuid::now_v7()));
        std::fs::write(&tmp, "RECONOPS_API_KEY=rk_test_12345\n").unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            read_0600_credential_file(&tmp),
            Err(SecurityError::UnsafeCredentialPermissions { .. })
        ));

        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).unwrap();
        let loaded = read_0600_credential_file(&tmp).unwrap();
        assert_eq!(loaded.as_str(), "rk_test_12345");
        let _ = std::fs::remove_file(&tmp);
    }
}
