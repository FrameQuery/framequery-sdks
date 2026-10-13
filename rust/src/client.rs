//! The client, its builder, and request execution with retries.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::error::{missing_key_error, ApiError, Error, ErrorCode, ErrorKind, Result};
use crate::jobs::Jobs;
use crate::json::Obj;
use crate::process::{Process, Source};
use crate::resources::{Batches, Formats, Pricing, Quota, Webhooks};
use crate::transport::{Body, Clock, Request, ReqwestTransport, Response, SystemClock, Transport};

/// The default API base URL.
pub const DEFAULT_BASE_URL: &str = "https://api.framequery.com/v1/api";

/// The default timeout of each API request attempt.
///
/// Long enough for a create with a large metadata body on a slow link; uploads to storage have
/// their own 10-minute limit per request.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

/// The default number of retries (at most four attempts).
pub const DEFAULT_MAX_RETRIES: u32 = 3;

/// First retry backoff in seconds (DESIGN.md section 7.1).
pub(crate) const INITIAL_BACKOFF: f64 = 0.5;
/// Backoff cap in seconds.
pub(crate) const MAX_BACKOFF: f64 = 8.0;
/// Up to 25% of the backoff is randomly removed so clients do not retry in lockstep.
pub(crate) const BACKOFF_JITTER: f64 = 0.25;
/// A longer `Retry-After` is returned to the caller instead of slept (e.g. `THROTTLED`, 3600 s).
pub(crate) const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

const ENV_API_KEY: &str = "FRAMEQUERY_API_KEY";
const ENV_BASE_URL: &str = "FRAMEQUERY_BASE_URL";
const ENV_WEBHOOK_SECRET: &str = "FRAMEQUERY_WEBHOOK_SECRET";

/// The user agent: `framequery-rust/<version> (rust; <os>)`.
pub(crate) fn user_agent() -> String {
    format!(
        "framequery-rust/{} (rust; {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    )
}

pub(crate) struct Inner {
    pub(crate) api_key: Option<String>,
    pub(crate) base_url: String,
    pub(crate) webhook_secret: Option<String>,
    pub(crate) timeout: Duration,
    pub(crate) max_retries: u32,
    pub(crate) default_headers: Vec<(String, String)>,
    pub(crate) transport: Arc<dyn Transport>,
    pub(crate) upload_transport: Arc<dyn Transport>,
    pub(crate) clock: Arc<dyn Clock>,
}

/// A FrameQuery API client.
///
/// Cheap to clone (clones share one connection pool). A client without an API key can still
/// call the keyless endpoints ([`Client::pricing`], [`Client::formats`]) and verify webhooks.
///
/// # Examples
///
/// ```no_run
/// # async fn run() -> framequery::Result<()> {
/// let client = framequery::Client::from_env()?; // reads FRAMEQUERY_API_KEY
/// let result = client.process("interview.mp4").await?; // or an https:// URL
/// if let Some(t) = &result.transcript {
///     println!("{}", t.text);
/// }
/// # Ok(())
/// # }
/// ```
#[derive(Clone)]
pub struct Client {
    pub(crate) inner: Arc<Inner>,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("base_url", &self.inner.base_url)
            .field(
                "api_key",
                &self.inner.api_key.as_ref().map(|_| "<redacted>"),
            )
            .field("max_retries", &self.inner.max_retries)
            .field("timeout", &self.inner.timeout)
            .finish_non_exhaustive()
    }
}

/// Builds a [`Client`]. Get one from [`Client::builder`].
#[derive(Default)]
pub struct ClientBuilder {
    api_key: Option<String>,
    base_url: Option<String>,
    webhook_secret: Option<String>,
    timeout: Option<Duration>,
    max_retries: Option<u32>,
    default_headers: Vec<(String, String)>,
    http_client: Option<reqwest::Client>,
}

impl fmt::Debug for ClientBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClientBuilder")
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("base_url", &self.base_url)
            .field("timeout", &self.timeout)
            .field("max_retries", &self.max_retries)
            .finish_non_exhaustive()
    }
}

impl ClientBuilder {
    /// Sets the API key (default: `FRAMEQUERY_API_KEY`).
    #[must_use]
    pub fn api_key(mut self, key: impl Into<String>) -> Self {
        self.api_key = Some(key.into());
        self
    }

    /// Sets the API base URL (default: `FRAMEQUERY_BASE_URL`, else production).
    #[must_use]
    pub fn base_url(mut self, url: impl Into<String>) -> Self {
        self.base_url = Some(url.into());
        self
    }

    /// Sets the webhook secret used by [`Webhooks::verify`] (default: `FRAMEQUERY_WEBHOOK_SECRET`).
    #[must_use]
    pub fn webhook_secret(mut self, secret: impl Into<String>) -> Self {
        self.webhook_secret = Some(secret.into());
        self
    }

    /// Sets the timeout of each API request attempt (default 60 s).
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// Sets how many times a failed call is retried (default 3; 0 disables retries).
    #[must_use]
    pub fn max_retries(mut self, retries: u32) -> Self {
        self.max_retries = Some(retries);
        self
    }

    /// Adds a header to every API request. It is never sent to cloud storage.
    #[must_use]
    pub fn default_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.default_headers.push((name.into(), value.into()));
        self
    }

    /// Uses `client` for API requests (proxies, custom TLS).
    ///
    /// Uploads to cloud storage always use a separate client without default headers, cookies or
    /// redirects, so nothing configured here can leak to storage.
    #[must_use]
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http_client = Some(client);
        self
    }

    /// Builds the client.
    ///
    /// A missing API key is not an error: the first call that needs one returns
    /// [`ErrorKind::Authentication`] before any network I/O.
    ///
    /// # Errors
    ///
    /// Returns an [`ErrorKind::Connection`] error when the HTTP stack (TLS) cannot be initialized.
    pub fn build(self) -> Result<Client> {
        let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        let build_error = |e: reqwest::Error| Error::Api(ApiError::connection(false, Box::new(e)));
        let api_http = match self.http_client {
            Some(client) => client,
            None => reqwest::Client::builder().build().map_err(build_error)?,
        };
        let upload_http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(build_error)?;
        let base_url = self
            .base_url
            .filter(|u| !u.is_empty())
            .or_else(|| env(ENV_BASE_URL))
            .unwrap_or_else(|| DEFAULT_BASE_URL.to_owned());
        Ok(Client {
            inner: Arc::new(Inner {
                api_key: self
                    .api_key
                    .filter(|k| !k.is_empty())
                    .or_else(|| env(ENV_API_KEY)),
                base_url: base_url.trim_end_matches('/').to_owned(),
                webhook_secret: self
                    .webhook_secret
                    .filter(|s| !s.is_empty())
                    .or_else(|| env(ENV_WEBHOOK_SECRET)),
                timeout: self.timeout.unwrap_or(DEFAULT_TIMEOUT),
                max_retries: self.max_retries.unwrap_or(DEFAULT_MAX_RETRIES),
                default_headers: self.default_headers,
                transport: Arc::new(ReqwestTransport::new(api_http)),
                upload_transport: Arc::new(ReqwestTransport::new(upload_http)),
                clock: Arc::new(SystemClock::new()),
            }),
        })
    }
}

impl Client {
    /// Returns a builder for a configured client.
    #[must_use]
    pub fn builder() -> ClientBuilder {
        ClientBuilder::default()
    }

    /// Builds a client from the `FRAMEQUERY_*` environment variables.
    ///
    /// # Errors
    ///
    /// Returns an [`ErrorKind::Connection`] error when the HTTP stack (TLS) cannot be initialized.
    pub fn from_env() -> Result<Self> {
        ClientBuilder::default().build()
    }

    /// Returns the API base URL.
    #[must_use]
    pub fn base_url(&self) -> &str {
        &self.inner.base_url
    }

    /// Returns the configured retry count.
    #[must_use]
    pub fn max_retries(&self) -> u32 {
        self.inner.max_retries
    }

    /// Creates, inspects, waits for, lists and cancels jobs; reads their results.
    #[must_use]
    pub fn jobs(&self) -> Jobs<'_> {
        Jobs::new(self)
    }

    /// Creates up to 100 URL jobs in one request.
    #[must_use]
    pub fn batches(&self) -> Batches<'_> {
        Batches::new(self)
    }

    /// Reads the price table and exact estimates (no API key needed).
    #[must_use]
    pub fn pricing(&self) -> Pricing<'_> {
        Pricing::new(self)
    }

    /// Lists accepted formats and limits (no API key needed).
    #[must_use]
    pub fn formats(&self) -> Formats<'_> {
        Formats::new(self)
    }

    /// Reads the credit balance.
    #[must_use]
    pub fn quota(&self) -> Quota<'_> {
        Quota::new(self)
    }

    /// Verifies webhook deliveries and reads the delivery log.
    #[must_use]
    pub fn webhooks(&self) -> Webhooks<'_> {
        Webhooks::new(self)
    }

    /// Creates a job (URLs are fetched by the server, anything else is uploaded), waits for it
    /// and fetches its results.
    ///
    /// Configure it with the returned builder, then `.await` it (or call `.send().await`).
    ///
    /// # Examples
    ///
    /// ```no_run
    /// # async fn run(client: framequery::Client) -> framequery::Result<()> {
    /// use framequery::ProcessingMode;
    /// let result = client
    ///     .process("https://cdn.example.com/keynote.mp4")
    ///     .processing_mode(ProcessingMode::Transcript)
    ///     .await?;
    /// # Ok(())
    /// # }
    /// ```
    pub fn process(&self, source: impl Into<Source>) -> Process {
        Process::new(self.clone(), source.into())
    }

    // -- request execution ----------------------------------------------------------------------

    /// Runs `spec` with retries (DESIGN.md section 7).
    pub(crate) async fn execute(&self, spec: Spec) -> Result<Response> {
        let inner = &self.inner;
        let mut headers: Vec<(String, String)> = vec![
            ("accept".into(), "application/json".into()),
            ("user-agent".into(), user_agent()),
        ];
        for (name, value) in &inner.default_headers {
            let lower = name.to_ascii_lowercase();
            if !spec.auth && (lower == "authorization" || lower == "x-api-key") {
                continue; // Keyless discovery never sends a key, even one set as a default header.
            }
            headers.retain(|(n, _)| !n.eq_ignore_ascii_case(name));
            headers.push((name.clone(), value.clone()));
        }
        if spec.auth {
            let key = inner.api_key.as_deref().ok_or_else(missing_key_error)?;
            headers.retain(|(n, _)| !n.eq_ignore_ascii_case("authorization"));
            headers.push(("authorization".into(), format!("Bearer {key}")));
        }
        if let Some(key) = &spec.idempotency_key {
            headers.push(("idempotency-key".into(), key.clone()));
        }
        let payload = match &spec.body {
            Some(body) => {
                let mut body = body.clone();
                if let Some(key) = &spec.idempotency_key {
                    body.insert("idempotencyKey".into(), Value::String(key.clone()));
                }
                headers.push(("content-type".into(), "application/json".into()));
                Some(serde_json::to_vec(&body).unwrap_or_default())
            }
            None => None,
        };
        let mut url = format!("{}{}", inner.base_url, spec.path);
        if !spec.query.is_empty() {
            let query: Vec<String> = spec
                .query
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{}={}",
                        crate::transport::percent_encode(k),
                        crate::transport::percent_encode(v)
                    )
                })
                .collect();
            url.push('?');
            url.push_str(&query.join("&"));
        }

        let mut attempt: u32 = 1;
        loop {
            let request = Request {
                method: spec.method,
                url: url.clone(),
                headers: headers.clone(),
                body: payload.clone().map_or(Body::Empty, Body::Bytes),
                timeout: inner.timeout,
            };
            let error = match inner.transport.send(request).await {
                Ok(response) => {
                    let request_id = crate::error::header_str(&response.headers, "x-request-id");
                    log_request(&spec, attempt, Some(response.status), request_id);
                    if (200..300).contains(&response.status) {
                        return Ok(response);
                    }
                    ApiError::from_response(
                        response.status,
                        response.headers,
                        &response.body,
                        inner.clock.system_time(),
                    )
                }
                Err(err) => {
                    log_request(&spec, attempt, None, None);
                    ApiError::connection(err.timeout, err.source)
                }
            };
            let Some(delay) = self.retry_delay(&spec, &error, attempt) else {
                return Err(error.into());
            };
            tracing::event!(
                name: "framequery.request.retry",
                tracing::Level::INFO,
                http.request.method = spec.method,
                url.path = %spec.path,
                http.response.status_code = error.status(),
                error.code = error.code().map(ErrorCode::as_str),
                delay_ms = delay.as_millis() as u64,
                attempt = attempt + 1,
                "retrying {{http.request.method}} {{url.path}} in {{delay_ms}} ms"
            );
            inner.clock.sleep(delay).await;
            attempt += 1;
        }
    }

    /// How long to wait before retrying after `error` on `attempt` (1-based), or `None` to fail.
    fn retry_delay(&self, spec: &Spec, error: &ApiError, attempt: u32) -> Option<Duration> {
        if attempt > self.inner.max_retries {
            return None;
        }
        let status = error.status();
        let retryable = if error.kind().is_connection() {
            spec.retry_safe()
        } else if matches!(status, Some(429 | 503)) {
            true
        } else if status == Some(409) && error.code() == Some(&ErrorCode::IdempotencyInProgress) {
            spec.idempotency_key.is_some()
        } else if matches!(status, Some(408 | 500 | 502 | 504)) {
            spec.retry_safe()
        } else {
            false
        };
        if !retryable {
            return None;
        }
        match error.retry_after() {
            Some(after) if after > MAX_RETRY_AFTER => None,
            Some(after) => Some(after),
            None => Some(self.backoff(attempt)),
        }
    }

    /// Jittered exponential delay before retry `n` (1-based): `min(8, 0.5 * 2^(n-1)) * (1 - 0.25 r)`.
    pub(crate) fn backoff(&self, n: u32) -> Duration {
        let exponent = i32::try_from(n.saturating_sub(1))
            .unwrap_or(i32::MAX)
            .min(64);
        let base = MAX_BACKOFF.min(INITIAL_BACKOFF * 2_f64.powi(exponent));
        Duration::from_secs_f64(base * (1.0 - BACKOFF_JITTER * self.inner.clock.random()))
    }

    /// Runs `spec` and decodes `{"data": {...}, "requestId": "..."}`.
    pub(crate) async fn data(&self, spec: Spec) -> Result<(Obj, Option<String>)> {
        let response = self.execute(spec).await?;
        let mut top = decode_top(&response)?;
        let request_id = top.opt_string("requestId").or_else(|| {
            crate::error::header_str(&response.headers, "x-request-id").map(str::to_owned)
        });
        Ok((top.obj_or_empty("data"), request_id))
    }

    /// Runs `spec` and decodes `{"data": [...], ...}` into the item objects and the top object.
    pub(crate) async fn data_list(&self, spec: Spec) -> Result<(Vec<Obj>, Obj)> {
        let response = self.execute(spec).await?;
        let mut top = decode_top(&response)?;
        Ok((top.obj_list("data"), top))
    }
}

fn decode_top(response: &Response) -> Result<Obj> {
    if let Ok(value @ Value::Object(_)) = serde_json::from_slice::<Value>(&response.body) {
        return Ok(Obj::new(value));
    }
    let text = String::from_utf8_lossy(&response.body);
    let snippet: String = text.trim().chars().take(200).collect();
    let mut err = ApiError::local(
        ErrorKind::Other,
        format!("Expected a JSON object response, got: {snippet:?}"),
    );
    err.set_status(response.status);
    Err(err.into())
}

fn log_request(spec: &Spec, attempt: u32, status: Option<u16>, request_id: Option<&str>) {
    tracing::event!(
        name: "framequery.request",
        tracing::Level::DEBUG,
        http.request.method = spec.method,
        url.path = %spec.path,
        http.response.status_code = status,
        attempt,
        request_id,
        "{{http.request.method}} {{url.path}} -> {{http.response.status_code}}"
    );
}

/// One API call.
#[derive(Debug, Clone)]
pub(crate) struct Spec {
    pub(crate) method: &'static str,
    pub(crate) path: String,
    pub(crate) query: Vec<(String, String)>,
    pub(crate) body: Option<Map<String, Value>>,
    pub(crate) auth: bool,
    pub(crate) idempotency_key: Option<String>,
}

impl Spec {
    pub(crate) fn get(path: impl Into<String>) -> Self {
        Self {
            method: "GET",
            path: path.into(),
            query: Vec::new(),
            body: None,
            auth: true,
            idempotency_key: None,
        }
    }

    pub(crate) fn post(path: impl Into<String>, body: Option<Map<String, Value>>) -> Self {
        Self {
            method: "POST",
            path: path.into(),
            query: Vec::new(),
            body,
            auth: true,
            idempotency_key: None,
        }
    }

    pub(crate) fn keyless(mut self) -> Self {
        self.auth = false;
        self
    }

    pub(crate) fn query(mut self, key: &str, value: impl Into<String>) -> Self {
        self.query.push((key.to_owned(), value.into()));
        self
    }

    pub(crate) fn idempotent(mut self, key: Option<String>) -> Self {
        self.idempotency_key = Some(key.unwrap_or_else(crate::transport::new_idempotency_key));
        self
    }

    /// GET, or a POST that carries an idempotency key (DESIGN.md 7.1).
    fn retry_safe(&self) -> bool {
        self.method == "GET" || self.idempotency_key.is_some()
    }
}

/// Formats a number the way the API expects in a query string (`3600`, `2699.2`).
pub(crate) fn format_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

// Rust guideline compliant 2026-02-16
