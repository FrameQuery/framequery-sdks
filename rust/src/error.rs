//! Error types: one [`Error`] enum mirroring the cross-language class tree.
//!
//! ```text
//! FrameQueryError                Error
//! ├── APIError                   Error::Api(ApiError), ApiError::kind() says which:
//! │   ├── InvalidRequestError        ErrorKind::InvalidRequest      400 / 413 / 415 / 422
//! │   ├── AuthenticationError        ErrorKind::Authentication      401, or no API key
//! │   ├── InsufficientCreditsError   ErrorKind::InsufficientCredits 402
//! │   ├── PermissionDeniedError      ErrorKind::PermissionDenied    403
//! │   ├── NotFoundError              ErrorKind::NotFound            404 NOT_FOUND
//! │   ├── ResultsUnavailableError    ErrorKind::ResultsUnavailable  404 RESULTS_UNAVAILABLE
//! │   ├── ConflictError              ErrorKind::Conflict            409
//! │   ├── ResultsNotReadyError       ErrorKind::ResultsNotReady     409 RESULTS_NOT_READY
//! │   ├── RateLimitError             ErrorKind::RateLimit           429
//! │   ├── InternalServerError        ErrorKind::InternalServer      5xx
//! │   └── APIConnectionError         ErrorKind::Connection          no HTTP response
//! │       └── APITimeoutError        ErrorKind::Timeout             timed out
//! ├── JobFailedError             Error::JobFailed
//! ├── JobCancelledError          Error::JobCancelled
//! ├── WaitTimeoutError           Error::WaitTimeout
//! ├── UploadError                Error::Upload
//! └── WebhookVerificationError   Error::WebhookVerification
//! ```
//!
//! `ApiError::kind()` returns the most specific kind, `ErrorKind::Other` for an unknown code and
//! status. [`ErrorKind::Timeout`] is also a connection error ([`ErrorKind::is_connection`]).

// Deliberate deviation from M-ERRORS-CANONICAL-STRUCTS: `ErrorKind` and `Error` are public enums
// because the cross-language DESIGN.md (section 14) pins this shape for every SDK, and errors do
// not capture a `Backtrace` (they cross async boundaries and are matched on, not printed).

use std::fmt;
use std::time::{Duration, SystemTime};

use reqwest::header::HeaderMap;
use serde_json::{Map, Value};

use crate::models::Job;

/// The result type of every fallible SDK call.
pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Every error the SDK returns (the cross-language `FrameQueryError`).
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// A failed API call (see [`ApiError::kind`]).
    #[error(transparent)]
    Api(#[from] ApiError),
    /// `process()`: the job ended `failed` or `expired`.
    #[error(transparent)]
    JobFailed(#[from] JobFailedError),
    /// `process()`: the job was cancelled.
    #[error(transparent)]
    JobCancelled(#[from] JobCancelledError),
    /// `jobs().wait()` / `process()` reached the deadline.
    #[error(transparent)]
    WaitTimeout(#[from] WaitTimeoutError),
    /// The direct upload to Google Cloud Storage failed.
    #[error(transparent)]
    Upload(#[from] UploadError),
    /// A webhook delivery failed verification.
    #[error(transparent)]
    WebhookVerification(#[from] WebhookVerificationError),
}

impl Error {
    /// Returns the API error, if this is one.
    #[must_use]
    pub fn as_api(&self) -> Option<&ApiError> {
        match self {
            Self::Api(e) => Some(e),
            _ => None,
        }
    }

    /// Returns the API error kind, if this is an API error.
    #[must_use]
    pub fn kind(&self) -> Option<ErrorKind> {
        self.as_api().map(ApiError::kind)
    }
}

/// The class of an [`ApiError`] (one variant per cross-language error class).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ErrorKind {
    /// 400 / 413 / 415 / 422: fix the request ([`ApiError::param`] names the field).
    InvalidRequest,
    /// 401, or no API key configured (returned before any network I/O).
    Authentication,
    /// 402: buy API credits or use a pay-as-you-go plan.
    InsufficientCredits,
    /// 403: account suspended (or a scope the key lacks).
    PermissionDenied,
    /// 404 `NOT_FOUND`: no such job (or track) for this key.
    NotFound,
    /// 404 `RESULTS_UNAVAILABLE`: the stage's output will never exist; stop polling.
    ResultsUnavailable,
    /// 409 `JOB_NOT_CANCELLABLE` or `IDEMPOTENCY_IN_PROGRESS`.
    Conflict,
    /// 409 `RESULTS_NOT_READY`: the stage may still complete; retry after `retry_after`.
    ResultsNotReady,
    /// 429 `RATE_LIMITED`, `TOO_MANY_ACTIVE_JOBS` or `THROTTLED`.
    RateLimit,
    /// 5xx.
    InternalServer,
    /// No HTTP response: DNS, TCP, TLS or a reset connection.
    Connection,
    /// The request timed out (also a connection error).
    Timeout,
    /// An unknown code and status (the base `APIError` class).
    Other,
}

impl ErrorKind {
    /// Returns whether no HTTP response arrived (connection error or timeout).
    #[must_use]
    pub fn is_connection(self) -> bool {
        matches!(self, Self::Connection | Self::Timeout)
    }

    /// Returns the canonical cross-language class name, e.g. `"RateLimitError"`.
    #[must_use]
    pub fn class_name(self) -> &'static str {
        match self {
            Self::InvalidRequest => "InvalidRequestError",
            Self::Authentication => "AuthenticationError",
            Self::InsufficientCredits => "InsufficientCreditsError",
            Self::PermissionDenied => "PermissionDeniedError",
            Self::NotFound => "NotFoundError",
            Self::ResultsUnavailable => "ResultsUnavailableError",
            Self::Conflict => "ConflictError",
            Self::ResultsNotReady => "ResultsNotReadyError",
            Self::RateLimit => "RateLimitError",
            Self::InternalServer => "InternalServerError",
            Self::Connection => "APIConnectionError",
            Self::Timeout => "APITimeoutError",
            Self::Other => "APIError",
        }
    }
}

macro_rules! error_codes {
    ($($(#[$doc:meta])* $variant:ident => $wire:literal,)*) => {
        /// A stable API error code. Unknown future codes are kept as [`ErrorCode::Unknown`].
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        #[non_exhaustive]
        pub enum ErrorCode {
            $($(#[$doc])* $variant,)*
            /// A code this SDK version does not know, kept verbatim.
            Unknown(String),
        }

        impl ErrorCode {
            /// Returns the wire value, e.g. `"RATE_LIMITED"`.
            #[must_use]
            pub fn as_str(&self) -> &str {
                match self {
                    $(Self::$variant => $wire,)*
                    Self::Unknown(s) => s,
                }
            }

            /// Parses a wire value; unknown codes become [`ErrorCode::Unknown`].
            #[must_use]
            pub fn parse(code: &str) -> Self {
                match code {
                    $($wire => Self::$variant,)*
                    other => Self::Unknown(other.to_owned()),
                }
            }
        }
    };
}

error_codes! {
    /// 400: a request field is invalid.
    InvalidRequest => "INVALID_REQUEST",
    /// 400: the URL is not an absolute https URL.
    InvalidUrl => "INVALID_URL",
    /// 400: the URL points to a private address.
    UrlNotAllowed => "URL_NOT_ALLOWED",
    /// 400: `callbackUrl` is not a public HTTPS URL.
    InvalidCallbackUrl => "INVALID_CALLBACK_URL",
    /// 401: missing or invalid API key.
    Unauthorized => "UNAUTHORIZED",
    /// 403: the key lacks a scope (reserved).
    InsufficientScope => "INSUFFICIENT_SCOPE",
    /// 403: the account is suspended.
    AccountSuspended => "ACCOUNT_SUSPENDED",
    /// 404: no such job or track.
    NotFound => "NOT_FOUND",
    /// 402: not enough credits.
    InsufficientCredits => "INSUFFICIENT_CREDITS",
    /// 409: the job already finished.
    JobNotCancellable => "JOB_NOT_CANCELLABLE",
    /// 413: the file exceeds the size limit of its format tier.
    FileTooLarge => "FILE_TOO_LARGE",
    /// 415: the format is not supported.
    UnsupportedFormat => "UNSUPPORTED_FORMAT",
    /// 429: per-account rate limit.
    RateLimited => "RATE_LIMITED",
    /// 429: too many active jobs.
    TooManyActiveJobs => "TOO_MANY_ACTIVE_JOBS",
    /// 429: job creation is restricted for this account.
    Throttled => "THROTTLED",
    /// 500: internal error.
    InternalError => "INTERNAL_ERROR",
    /// 503: temporarily unavailable.
    ServiceUnavailable => "SERVICE_UNAVAILABLE",
    /// 409: a request with this idempotency key is still running.
    IdempotencyInProgress => "IDEMPOTENCY_IN_PROGRESS",
    /// 422: the idempotency key was used with a different body.
    IdempotencyBodyMismatch => "IDEMPOTENCY_BODY_MISMATCH",
    /// 409: the stage's results are not ready yet.
    ResultsNotReady => "RESULTS_NOT_READY",
    /// 404: the stage's results will never exist.
    ResultsUnavailable => "RESULTS_UNAVAILABLE",
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Base URL of the error code documentation.
const ERROR_DOCS_URL: &str = "https://framequery.com/docs/errors#";

#[derive(Debug)]
struct ApiErrorInner {
    kind: ErrorKind,
    status: Option<u16>,
    code: Option<ErrorCode>,
    message: String,
    doc_url: Option<String>,
    param: Option<String>,
    request_id: Option<String>,
    retry_after: Option<Duration>,
    body: Option<Map<String, Value>>,
    headers: HeaderMap,
    source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

/// A failed API call (the cross-language `APIError` and its subclasses).
///
/// The class is [`ApiError::kind`]; the other accessors mirror the fields every SDK exposes.
#[derive(Debug)]
pub struct ApiError {
    inner: Box<ApiErrorInner>,
}

impl ApiError {
    fn new(kind: ErrorKind, message: String) -> Self {
        Self {
            inner: Box::new(ApiErrorInner {
                kind,
                status: None,
                code: None,
                message,
                doc_url: None,
                param: None,
                request_id: None,
                retry_after: None,
                body: None,
                headers: HeaderMap::new(),
                source: None,
            }),
        }
    }

    /// Builds the typed error for a non-2xx response (DESIGN.md section 6).
    pub(crate) fn from_response(
        status: u16,
        headers: HeaderMap,
        body: &[u8],
        now: SystemTime,
    ) -> Self {
        let text = String::from_utf8_lossy(body);
        let trimmed = text.trim();
        let decoded = if trimmed.is_empty() {
            None
        } else {
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Object(map)) => Some(map),
                _ => None,
            }
        };
        // Empty strings count as absent, as in the reference (`body.get("error") or ...`).
        let field = |map: &Map<String, Value>, key: &str| {
            map.get(key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let (message, code, doc_url, param, request_id) = if let Some(map) = &decoded {
            (
                field(map, "error").unwrap_or_else(|| format!("HTTP {status}")),
                field(map, "code"),
                field(map, "docUrl"),
                field(map, "param"),
                field(map, "requestId"),
            )
        } else {
            let snippet: String = trimmed.chars().take(200).collect();
            let message = if snippet.is_empty() {
                format!("HTTP {status}")
            } else {
                format!("HTTP {status}: {snippet}")
            };
            (message, None, None, None, None)
        };
        let doc_url = doc_url.or_else(|| code.as_ref().map(|c| format!("{ERROR_DOCS_URL}{c}")));
        let request_id =
            request_id.or_else(|| header_str(&headers, "x-request-id").map(str::to_owned));
        let retry_after =
            header_str(&headers, "retry-after").and_then(|v| parse_retry_after(v, now));
        let code = code.as_deref().map(ErrorCode::parse);
        let kind = error_kind(status, code.as_ref());
        let mut err = Self::new(kind, message);
        let inner = &mut err.inner;
        inner.status = Some(status);
        inner.code = code;
        inner.doc_url = doc_url;
        inner.param = param;
        inner.request_id = request_id;
        inner.retry_after = retry_after;
        inner.body = decoded;
        inner.headers = headers;
        err
    }

    /// An error raised locally (no HTTP response).
    pub(crate) fn local(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self::new(kind, message.into())
    }

    /// A connection error or timeout with its transport cause.
    pub(crate) fn connection(
        timeout: bool,
        source: Box<dyn std::error::Error + Send + Sync>,
    ) -> Self {
        let (kind, message) = if timeout {
            (ErrorKind::Timeout, "Request timed out.".to_owned())
        } else {
            (ErrorKind::Connection, format!("Connection error: {source}"))
        };
        let mut err = Self::new(kind, message);
        err.inner.source = Some(source);
        err
    }

    pub(crate) fn set_status(&mut self, status: u16) {
        self.inner.status = Some(status);
    }

    /// Returns the error class.
    #[must_use]
    pub fn kind(&self) -> ErrorKind {
        self.inner.kind
    }

    /// Returns the HTTP status, or `None` when there was no response.
    #[must_use]
    pub fn status(&self) -> Option<u16> {
        self.inner.status
    }

    /// Returns the stable error code, or `None` when the body had none.
    #[must_use]
    pub fn code(&self) -> Option<&ErrorCode> {
        self.inner.code.as_ref()
    }

    /// Returns the human-readable message (body `error`, else `HTTP <status>`).
    #[must_use]
    pub fn message(&self) -> &str {
        &self.inner.message
    }

    /// Returns the documentation URL of the code.
    #[must_use]
    pub fn doc_url(&self) -> Option<&str> {
        self.inner.doc_url.as_deref()
    }

    /// Returns the request field that is wrong (a JSON path), when one is.
    #[must_use]
    pub fn param(&self) -> Option<&str> {
        self.inner.param.as_deref()
    }

    /// Returns the request id for support (body `requestId`, else `X-Request-Id`).
    #[must_use]
    pub fn request_id(&self) -> Option<&str> {
        self.inner.request_id.as_deref()
    }

    /// Returns the server's `Retry-After` (delta-seconds or HTTP date).
    #[must_use]
    pub fn retry_after(&self) -> Option<Duration> {
        self.inner.retry_after
    }

    /// Returns the decoded JSON error body; extra fields such as `maxUploadBytes` live here.
    #[must_use]
    pub fn body(&self) -> Option<&Map<String, Value>> {
        self.inner.body.as_ref()
    }

    /// Returns the response headers (empty when there was no response).
    #[must_use]
    pub fn headers(&self) -> &HeaderMap {
        &self.inner.headers
    }

    fn body_str(&self, key: &str) -> Option<&str> {
        self.inner.body.as_ref()?.get(key)?.as_str()
    }

    fn results_error(&self) -> bool {
        matches!(
            self.inner.kind,
            ErrorKind::ResultsUnavailable | ErrorKind::ResultsNotReady
        )
    }

    /// Returns why results are unavailable (`processing_mode`, `no_audio`, `track_failed`, ...).
    #[must_use]
    pub fn reason(&self) -> Option<&str> {
        (self.inner.kind == ErrorKind::ResultsUnavailable)
            .then(|| self.body_str("reason"))
            .flatten()
    }

    /// Returns the job state reported with a results error.
    #[must_use]
    pub fn state(&self) -> Option<&str> {
        self.results_error()
            .then(|| self.body_str("state"))
            .flatten()
    }

    /// Returns the stage (`ingest`, `vision`, `transcript`) reported with a results error.
    #[must_use]
    pub fn stage(&self) -> Option<&str> {
        self.results_error()
            .then(|| self.body_str("stage"))
            .flatten()
    }

    /// Returns the stage status reported with a results error.
    #[must_use]
    pub fn stage_status(&self) -> Option<&str> {
        self.results_error()
            .then(|| self.body_str("stageStatus"))
            .flatten()
    }

    /// Returns the failure code of a failed stage or track (`RESULTS_UNAVAILABLE`).
    #[must_use]
    pub fn error_code(&self) -> Option<&str> {
        (self.inner.kind == ErrorKind::ResultsUnavailable)
            .then(|| self.body_str("errorCode"))
            .flatten()
    }

    /// Returns the failed audio track (`RESULTS_UNAVAILABLE` with reason `track_failed`).
    #[must_use]
    pub fn track_index(&self) -> Option<i64> {
        if self.inner.kind != ErrorKind::ResultsUnavailable {
            return None;
        }
        self.inner.body.as_ref()?.get("trackIndex")?.as_i64()
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.inner.message)?;
        let mut parts = Vec::new();
        if let Some(status) = self.inner.status {
            parts.push(format!("status {status}"));
        }
        if let Some(code) = &self.inner.code {
            parts.push(format!("code {code}"));
        }
        if let Some(id) = &self.inner.request_id {
            parts.push(format!("request {id}"));
        }
        if !parts.is_empty() {
            write!(f, " ({})", parts.join(", "))?;
        }
        Ok(())
    }
}

impl std::error::Error for ApiError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.inner
            .source
            .as_deref()
            .map(|e| e as &(dyn std::error::Error + 'static))
    }
}

/// The code decides first; the status decides when the code is missing or unknown.
fn error_kind(status: u16, code: Option<&ErrorCode>) -> ErrorKind {
    use ErrorCode as C;
    if let Some(code) = code {
        let kind = match code {
            C::InvalidRequest
            | C::InvalidUrl
            | C::UrlNotAllowed
            | C::InvalidCallbackUrl
            | C::FileTooLarge
            | C::UnsupportedFormat
            | C::IdempotencyBodyMismatch => Some(ErrorKind::InvalidRequest),
            C::Unauthorized => Some(ErrorKind::Authentication),
            C::InsufficientCredits => Some(ErrorKind::InsufficientCredits),
            C::InsufficientScope | C::AccountSuspended => Some(ErrorKind::PermissionDenied),
            C::NotFound => Some(ErrorKind::NotFound),
            C::ResultsUnavailable => Some(ErrorKind::ResultsUnavailable),
            C::JobNotCancellable | C::IdempotencyInProgress => Some(ErrorKind::Conflict),
            C::ResultsNotReady => Some(ErrorKind::ResultsNotReady),
            C::RateLimited | C::TooManyActiveJobs | C::Throttled => Some(ErrorKind::RateLimit),
            C::InternalError | C::ServiceUnavailable => Some(ErrorKind::InternalServer),
            C::Unknown(_) => None,
        };
        if let Some(kind) = kind {
            return kind;
        }
    }
    match status {
        400 | 413 | 415 | 422 => ErrorKind::InvalidRequest,
        401 => ErrorKind::Authentication,
        402 => ErrorKind::InsufficientCredits,
        403 => ErrorKind::PermissionDenied,
        404 => ErrorKind::NotFound,
        409 => ErrorKind::Conflict,
        429 => ErrorKind::RateLimit,
        s if s >= 500 => ErrorKind::InternalServer,
        _ => ErrorKind::Other,
    }
}

pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Parses `Retry-After`: delta-seconds (fractions allowed) or an HTTP date.
pub(crate) fn parse_retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(seconds) = value.parse::<f64>() {
        return (seconds.is_finite() && seconds >= 0.0)
            .then(|| Duration::from_secs_f64(seconds.min(1e12)));
    }
    let when = parse_http_date(value)?;
    Some(when.duration_since(now).unwrap_or(Duration::ZERO))
}

/// Parses an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`), the form `Retry-After` uses.
fn parse_http_date(value: &str) -> Option<SystemTime> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() != 6 || parts[5] != "GMT" {
        return None;
    }
    let day: u64 = parts[1].parse().ok()?;
    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|m| *m == parts[2])? as u64
        + 1;
    let year: i64 = parts[3].parse().ok()?;
    let hms: Vec<u64> = parts[4]
        .split(':')
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    if hms.len() != 3 || !(1..=31).contains(&day) {
        return None;
    }
    // Days from civil (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400) as u64;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    let secs = days * 86_400 + (hms[0] * 3600 + hms[1] * 60 + hms[2]) as i64;
    u64::try_from(secs)
        .ok()
        .map(|s| SystemTime::UNIX_EPOCH + Duration::from_secs(s))
}

pub(crate) fn missing_key_error() -> ApiError {
    ApiError::local(
        ErrorKind::Authentication,
        "No API key provided. Pass ClientBuilder::api_key(...) or set the FRAMEQUERY_API_KEY \
         environment variable.",
    )
}

/// `process()`: the job ended `failed` or `expired`.
///
/// Completed stages stay readable: `client.jobs().transcript(&err.job().job_id)` still works.
#[derive(Debug)]
pub struct JobFailedError {
    job: Box<Job>,
    code: Option<String>,
    stage: Option<String>,
}

impl JobFailedError {
    pub(crate) fn new(job: Job) -> Self {
        let (code, stage) = match &job.error {
            Some(e) => (Some(e.code.clone()), e.stage.clone()),
            None if job.state == crate::models::JobState::Expired => {
                (Some("EXPIRED".to_owned()), None)
            }
            None => (None, None),
        };
        Self {
            job: Box::new(job),
            code,
            stage,
        }
    }

    /// Returns the terminal job.
    #[must_use]
    pub fn job(&self) -> &Job {
        &self.job
    }

    /// Returns the failure code (`VISION_FAILED`, ..., `EXPIRED` for an expired job).
    #[must_use]
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }

    /// Returns the failing stage, when known.
    #[must_use]
    pub fn stage(&self) -> Option<&str> {
        self.stage.as_deref()
    }
}

impl fmt::Display for JobFailedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Job {} {}", self.job.job_id, self.job.state)?;
        if let Some(code) = &self.code {
            write!(f, " ({code})")?;
        }
        if let Some(message) = self
            .job
            .error
            .as_ref()
            .map(|e| e.message.as_str())
            .filter(|m| !m.is_empty())
        {
            write!(f, ": {message}")?;
        }
        Ok(())
    }
}

impl std::error::Error for JobFailedError {}

/// `process()`: the job was cancelled.
#[derive(Debug)]
pub struct JobCancelledError {
    job: Box<Job>,
}

impl JobCancelledError {
    pub(crate) fn new(job: Job) -> Self {
        Self { job: Box::new(job) }
    }

    /// Returns the cancelled job.
    #[must_use]
    pub fn job(&self) -> &Job {
        &self.job
    }
}

impl fmt::Display for JobCancelledError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Job {} was cancelled", self.job.job_id)
    }
}

impl std::error::Error for JobCancelledError {}

/// `jobs().wait()` / `process()` reached the deadline before the job became terminal.
#[derive(Debug)]
pub struct WaitTimeoutError {
    job: Box<Job>,
    timeout: Duration,
}

impl WaitTimeoutError {
    pub(crate) fn new(job: Job, timeout: Duration) -> Self {
        Self {
            job: Box::new(job),
            timeout,
        }
    }

    /// Returns the last job seen.
    #[must_use]
    pub fn job(&self) -> &Job {
        &self.job
    }

    /// Returns the deadline that passed.
    #[must_use]
    pub fn timeout(&self) -> Duration {
        self.timeout
    }
}

impl fmt::Display for WaitTimeoutError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = self.job.state.as_str();
        let state = if state.is_empty() { "unknown" } else { state };
        write!(
            f,
            "Job {} still {state} after {:?}",
            self.job.job_id, self.timeout
        )
    }
}

impl std::error::Error for WaitTimeoutError {}

/// The direct upload to Google Cloud Storage failed.
#[derive(Debug)]
pub struct UploadError {
    message: String,
    status: Option<u16>,
    offset: u64,
    source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl UploadError {
    pub(crate) fn new(message: impl Into<String>, status: Option<u16>, offset: u64) -> Self {
        Self {
            message: message.into(),
            status,
            offset,
            source: None,
        }
    }

    pub(crate) fn with_source(mut self, source: Box<dyn std::error::Error + Send + Sync>) -> Self {
        self.source = Some(source);
        self
    }

    /// Returns the last HTTP status from storage, or `None` when storage never answered.
    #[must_use]
    pub fn status(&self) -> Option<u16> {
        self.status
    }

    /// Returns the byte offset the upload had reached.
    #[must_use]
    pub fn offset(&self) -> u64 {
        self.offset
    }
}

impl fmt::Display for UploadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for UploadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_deref()
            .map(|e| e as &(dyn std::error::Error + 'static))
    }
}

/// Why a webhook delivery failed verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum WebhookErrorReason {
    /// `webhook-id`, `webhook-timestamp` or `webhook-signature` is missing.
    MissingHeader,
    /// `webhook-timestamp` is not an integer Unix time.
    InvalidTimestamp,
    /// The timestamp is older than the tolerance (a possible replay).
    TimestampTooOld,
    /// The timestamp is further in the future than the tolerance.
    TimestampTooNew,
    /// No secret, or the secret is not valid base64.
    InvalidSecret,
    /// No `v1` signature matches the payload.
    InvalidSignature,
    /// The verified body is not a JSON object.
    InvalidPayload,
}

impl WebhookErrorReason {
    /// Returns the cross-language reason string, e.g. `"timestamp_too_old"`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MissingHeader => "missing_header",
            Self::InvalidTimestamp => "invalid_timestamp",
            Self::TimestampTooOld => "timestamp_too_old",
            Self::TimestampTooNew => "timestamp_too_new",
            Self::InvalidSecret => "invalid_secret",
            Self::InvalidSignature => "invalid_signature",
            Self::InvalidPayload => "invalid_payload",
        }
    }
}

impl fmt::Display for WebhookErrorReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A webhook delivery is not genuine (see [`WebhookVerificationError::reason`]).
#[derive(Debug)]
pub struct WebhookVerificationError {
    reason: WebhookErrorReason,
    message: String,
}

impl WebhookVerificationError {
    pub(crate) fn new(reason: WebhookErrorReason, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }

    /// Returns why verification failed.
    #[must_use]
    pub fn reason(&self) -> WebhookErrorReason {
        self.reason
    }
}

impl fmt::Display for WebhookVerificationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for WebhookVerificationError {}
