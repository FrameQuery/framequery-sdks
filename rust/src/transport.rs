//! The I/O seams: an HTTP transport and a clock.
//!
//! Production uses reqwest and tokio; the conformance suite swaps in a scripted transport and a
//! fake clock that only advances inside `sleep`.

use std::fmt;
use std::fmt::Write as _;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::time::{Duration, SystemTime};

use futures_core::Stream;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

/// A boxed, `Send` future.
pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A streamed request body.
pub(crate) type BodyStream = Pin<Box<dyn Stream<Item = io::Result<Vec<u8>>> + Send>>;

/// A request body.
pub(crate) enum Body {
    /// No body.
    Empty,
    /// An in-memory body.
    Bytes(Vec<u8>),
    /// A streamed body (its length, when known, is in the `content-length` header).
    Stream(BodyStream),
}

impl fmt::Debug for Body {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("Empty"),
            Self::Bytes(b) => write!(f, "Bytes({} bytes)", b.len()),
            Self::Stream(_) => f.write_str("Stream"),
        }
    }
}

/// One HTTP request. Header names are sent as given.
#[derive(Debug)]
pub(crate) struct Request {
    pub(crate) method: &'static str,
    pub(crate) url: String,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Body,
    pub(crate) timeout: Duration,
}

/// One HTTP response, body read in full.
#[derive(Debug)]
pub(crate) struct Response {
    pub(crate) status: u16,
    pub(crate) headers: HeaderMap,
    pub(crate) body: Vec<u8>,
}

/// No response arrived.
#[derive(Debug)]
pub(crate) struct TransportError {
    pub(crate) timeout: bool,
    pub(crate) source: Box<dyn std::error::Error + Send + Sync>,
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.source, f)
    }
}

/// Sends HTTP requests.
pub(crate) trait Transport: Send + Sync + fmt::Debug {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, TransportError>>;
}

/// The reqwest transport.
#[derive(Debug, Clone)]
pub(crate) struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    pub(crate) fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

fn transport_error(err: reqwest::Error) -> TransportError {
    TransportError {
        timeout: err.is_timeout(),
        source: Box::new(err),
    }
}

impl Transport for ReqwestTransport {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, TransportError>> {
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|e| {
                TransportError {
                    timeout: false,
                    source: Box::new(e),
                }
            })?;
            let mut headers = HeaderMap::new();
            for (name, value) in &request.headers {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|e| TransportError {
                    timeout: false,
                    source: Box::new(e),
                })?;
                let value = HeaderValue::from_str(value).map_err(|e| TransportError {
                    timeout: false,
                    source: Box::new(e),
                })?;
                headers.append(name, value);
            }
            let mut builder = self
                .client
                .request(method, &request.url)
                .headers(headers)
                .timeout(request.timeout);
            builder = match request.body {
                Body::Empty => builder,
                Body::Bytes(bytes) => builder.body(bytes),
                Body::Stream(stream) => builder.body(reqwest::Body::wrap_stream(stream)),
            };
            let response = builder.send().await.map_err(transport_error)?;
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            let body = response.bytes().await.map_err(transport_error)?.to_vec();
            Ok(Response {
                status,
                headers,
                body,
            })
        })
    }
}

/// Time and randomness.
pub(crate) trait Clock: Send + Sync + fmt::Debug {
    /// Monotonic time since an arbitrary origin.
    fn now(&self) -> Duration;
    /// Wall-clock time (for `Retry-After` dates).
    fn system_time(&self) -> SystemTime;
    /// Sleeps for `duration`.
    fn sleep(&self, duration: Duration) -> BoxFuture<'static, ()>;
    /// A uniform random number in `[0, 1)` (retry jitter).
    fn random(&self) -> f64;
}

/// The tokio clock.
#[derive(Debug)]
pub(crate) struct SystemClock {
    origin: tokio::time::Instant,
}

impl SystemClock {
    pub(crate) fn new() -> Self {
        Self {
            origin: tokio::time::Instant::now(),
        }
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.origin.elapsed()
    }

    fn system_time(&self) -> SystemTime {
        SystemTime::now()
    }

    fn sleep(&self, duration: Duration) -> BoxFuture<'static, ()> {
        Box::pin(tokio::time::sleep(duration))
    }

    fn random(&self) -> f64 {
        let mut buf = [0_u8; 8];
        if getrandom::getrandom(&mut buf).is_err() {
            return 0.5; // Jitter only spreads retries; a fixed midpoint is a safe fallback.
        }
        (u64::from_le_bytes(buf) >> 11) as f64 / (1_u64 << 53) as f64
    }
}

/// A random UUIDv4 for idempotency keys.
///
/// # Panics
///
/// Panics if the operating system's random source fails (an unusable system).
pub(crate) fn new_idempotency_key() -> String {
    let mut b = [0_u8; 16];
    getrandom::getrandom(&mut b).expect("the operating system random source failed");
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
    let hex = b.iter().fold(String::with_capacity(32), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    });
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Percent-encodes everything but RFC 3986 unreserved characters.
pub(crate) fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

// Rust guideline compliant 2026-02-16
