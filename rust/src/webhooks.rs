//! Standard Webhooks verification (DESIGN.md section 12). Needs no API key.
//!
//! Deliveries carry `webhook-id`, `webhook-timestamp` and `webhook-signature`; the signature is
//! `v1,<base64 HMAC-SHA256>` over `{id}.{timestamp}.{raw body}` with the base64 key after the
//! `whsec_` prefix, compared in constant time. Two entries appear during a secret rotation.
//!
//! Verify the **raw** body you received: re-serialised JSON never matches.
//!
//! # Examples
//!
//! ```no_run
//! # fn handle(body: &[u8], headers: &reqwest::header::HeaderMap) -> framequery::Result<()> {
//! let event = framequery::webhooks::unwrap(body, headers, "whsec_...")?;
//! if event.r#type == "job.completed" {
//!     // Respond 2xx within 10 s and do the work asynchronously; dedupe on event.id.
//! }
//! # Ok(())
//! # }
//! ```

use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::error::{Error, Result, WebhookErrorReason, WebhookVerificationError};
use crate::json::Obj;
use crate::models::WebhookEvent;

/// How far a webhook timestamp may be from now, either way (exactly this is accepted).
pub const DEFAULT_TOLERANCE: Duration = Duration::from_secs(300);

const ENV_WEBHOOK_SECRET: &str = "FRAMEQUERY_WEBHOOK_SECRET";

/// Request headers, read case-insensitively.
///
/// Implemented for [`reqwest::header::HeaderMap`] (the `http` crate's map, also used by axum
/// and hyper), `HashMap` / `BTreeMap` of strings, and slices or vectors of name-value pairs.
pub trait Headers {
    /// Returns the value of `name` (lower case), compared case-insensitively.
    fn header(&self, name: &str) -> Option<String>;
}

impl Headers for reqwest::header::HeaderMap {
    fn header(&self, name: &str) -> Option<String> {
        self.get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    }
}

fn find<'a, K: AsRef<str> + 'a, V: AsRef<str> + 'a>(
    pairs: impl IntoIterator<Item = (&'a K, &'a V)>,
    name: &str,
) -> Option<String> {
    pairs
        .into_iter()
        .find(|(k, _)| k.as_ref().eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_ref().to_owned())
}

impl<K: AsRef<str>, V: AsRef<str>, S> Headers for HashMap<K, V, S> {
    fn header(&self, name: &str) -> Option<String> {
        find(self.iter(), name)
    }
}

impl<K: AsRef<str>, V: AsRef<str>> Headers for BTreeMap<K, V> {
    fn header(&self, name: &str) -> Option<String> {
        find(self.iter(), name)
    }
}

impl<K: AsRef<str>, V: AsRef<str>> Headers for [(K, V)] {
    fn header(&self, name: &str) -> Option<String> {
        find(self.iter().map(|(k, v)| (k, v)), name)
    }
}

impl<K: AsRef<str>, V: AsRef<str>> Headers for Vec<(K, V)> {
    fn header(&self, name: &str) -> Option<String> {
        self.as_slice().header(name)
    }
}

/// Verification options.
#[derive(Debug, Clone, Copy)]
pub struct VerifyOptions {
    /// Accepted clock skew (default 300 s).
    pub tolerance: Duration,
    /// The time to verify against (default: the system clock).
    pub now: Option<SystemTime>,
}

impl Default for VerifyOptions {
    fn default() -> Self {
        Self {
            tolerance: DEFAULT_TOLERANCE,
            now: None,
        }
    }
}

fn fail(reason: WebhookErrorReason, message: impl Into<String>) -> Error {
    Error::WebhookVerification(WebhookVerificationError::new(reason, message))
}

fn secret_key(secret: &str) -> Result<Vec<u8>> {
    let from_env;
    let secret = if secret.is_empty() {
        from_env = std::env::var(ENV_WEBHOOK_SECRET).unwrap_or_default();
        from_env.as_str()
    } else {
        secret
    };
    if secret.is_empty() {
        return Err(fail(
            WebhookErrorReason::InvalidSecret,
            format!(
                "No webhook secret. Pass one or set the {ENV_WEBHOOK_SECRET} environment variable."
            ),
        ));
    }
    let raw = secret.strip_prefix("whsec_").unwrap_or(secret);
    let key = STANDARD.decode(raw).map_err(|e| {
        fail(
            WebhookErrorReason::InvalidSecret,
            format!("The webhook secret is not valid base64: {e}"),
        )
    })?;
    if key.is_empty() {
        return Err(fail(
            WebhookErrorReason::InvalidSecret,
            "The webhook secret is empty.",
        ));
    }
    Ok(key)
}

/// Verifies a webhook delivery with `secret` (`""` reads `FRAMEQUERY_WEBHOOK_SECRET`).
///
/// # Errors
///
/// Returns [`Error::WebhookVerification`] with a [`WebhookErrorReason`] when a header is missing,
/// the timestamp is invalid or outside the tolerance, the secret is invalid, or no `v1`
/// signature matches.
pub fn verify(payload: &[u8], headers: &(impl Headers + ?Sized), secret: &str) -> Result<()> {
    verify_with(payload, headers, secret, &VerifyOptions::default())
}

/// [`verify`] with explicit options (tolerance, a fixed "now" for tests).
///
/// # Errors
///
/// Returns the same errors as [`verify`].
pub fn verify_with(
    payload: &[u8],
    headers: &(impl Headers + ?Sized),
    secret: &str,
    options: &VerifyOptions,
) -> Result<()> {
    let id = headers.header("webhook-id");
    let timestamp = headers.header("webhook-timestamp");
    let signature = headers.header("webhook-signature");
    let (Some(id), Some(timestamp), Some(signature)) =
        (id.clone(), timestamp.clone(), signature.clone())
    else {
        let missing: Vec<&str> = [
            ("webhook-id", &id),
            ("webhook-timestamp", &timestamp),
            ("webhook-signature", &signature),
        ]
        .iter()
        .filter(|(_, v)| v.is_none())
        .map(|(n, _)| *n)
        .collect();
        return Err(fail(
            WebhookErrorReason::MissingHeader,
            format!("Missing webhook header(s): {}", missing.join(", ")),
        ));
    };

    let ts_text = timestamp.trim();
    let ts: i64 = if !ts_text.is_empty() && ts_text.bytes().all(|b| b.is_ascii_digit()) {
        ts_text.parse().map_err(|e| {
            fail(
                WebhookErrorReason::InvalidTimestamp,
                format!("webhook-timestamp is out of range: {e}"),
            )
        })?
    } else {
        return Err(fail(
            WebhookErrorReason::InvalidTimestamp,
            "webhook-timestamp is not an integer Unix time.",
        ));
    };
    let now = options.now.unwrap_or_else(SystemTime::now);
    let now = match now.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_secs()).unwrap_or(i64::MAX),
    };
    let tolerance = i64::try_from(options.tolerance.as_secs()).unwrap_or(i64::MAX);
    if now.saturating_sub(ts) > tolerance {
        return Err(fail(
            WebhookErrorReason::TimestampTooOld,
            "The webhook timestamp is too old (possible replay).",
        ));
    }
    if ts.saturating_sub(now) > tolerance {
        return Err(fail(
            WebhookErrorReason::TimestampTooNew,
            "The webhook timestamp is in the future.",
        ));
    }

    let key = secret_key(secret)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).map_err(|e| {
        fail(
            WebhookErrorReason::InvalidSecret,
            format!("The webhook secret is unusable: {e}"),
        )
    })?;
    mac.update(format!("{id}.{ts_text}.").as_bytes());
    mac.update(payload);
    let expected = STANDARD.encode(mac.finalize().into_bytes());

    let mut matched = false;
    for entry in signature.split(' ') {
        let Some((version, value)) = entry.split_once(',') else {
            continue;
        };
        if version == "v1" && bool::from(expected.as_bytes().ct_eq(value.as_bytes())) {
            matched = true;
        }
    }
    if matched {
        Ok(())
    } else {
        Err(fail(
            WebhookErrorReason::InvalidSignature,
            "No webhook signature matches the payload.",
        ))
    }
}

/// Verifies a delivery, then parses it into a [`WebhookEvent`] whose `id` is `webhook-id`.
///
/// # Errors
///
/// Returns the errors of [`verify`], and [`WebhookErrorReason::InvalidPayload`] when the
/// verified body is not a JSON object.
pub fn unwrap(
    payload: &[u8],
    headers: &(impl Headers + ?Sized),
    secret: &str,
) -> Result<WebhookEvent> {
    unwrap_with(payload, headers, secret, &VerifyOptions::default())
}

/// [`unwrap`] with explicit options.
///
/// # Errors
///
/// Returns the same errors as [`unwrap`].
pub fn unwrap_with(
    payload: &[u8],
    headers: &(impl Headers + ?Sized),
    secret: &str,
    options: &VerifyOptions,
) -> Result<WebhookEvent> {
    verify_with(payload, headers, secret, options)?;
    let body: serde_json::Value = serde_json::from_slice(payload).map_err(|e| {
        fail(
            WebhookErrorReason::InvalidPayload,
            format!("The webhook body is not valid JSON: {e}"),
        )
    })?;
    if !body.is_object() {
        return Err(fail(
            WebhookErrorReason::InvalidPayload,
            "The webhook body is not a JSON object.",
        ));
    }
    let id = headers.header("webhook-id").unwrap_or_default();
    Ok(WebhookEvent::parse(Obj::new(body), id))
}

// Rust guideline compliant 2026-02-16
