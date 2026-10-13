//! Rust client for the [FrameQuery API](https://framequery.com): scene detection, frame captions
//! and transcripts for any video or audio file.
//!
//! ```no_run
//! # async fn run() -> framequery::Result<()> {
//! let client = framequery::Client::from_env()?; // reads FRAMEQUERY_API_KEY
//! let result = client.process("interview.mp4").await?; // or an https:// URL: upload, wait, fetch
//!
//! if let Some(transcript) = &result.transcript {
//!     println!("{}", transcript.text);
//! }
//! for scene in result.scenes.unwrap_or_default() {
//!     println!("{:.1}s  {}", scene.start_time, scene.description.unwrap_or_default());
//! }
//! # Ok(())
//! # }
//! ```
//!
//! # Surface
//!
//! Resources hang off the [`Client`]: [`Client::jobs`], [`Client::batches`], [`Client::pricing`],
//! [`Client::formats`], [`Client::quota`] and [`Client::webhooks`], plus [`Client::process`].
//! Calls with options return builders; every builder can be `.await`ed directly (it implements
//! [`IntoFuture`](std::future::IntoFuture)) or sent with `.send().await`. [`webhooks::verify`] and
//! [`webhooks::unwrap`] need no client at all.
//!
//! # Behaviour
//!
//! The behaviour shared by every FrameQuery SDK is specified in `DESIGN.md` at the root of the
//! SDK repository:
//!
//! * **Errors** are one [`Error`] enum; failed API calls are [`Error::Api`] with an [`ApiError`]
//!   whose [`ApiError::kind`] names the class and whose accessors carry the stable `code`,
//!   `doc_url`, `param`, `request_id` and `retry_after`.
//! * **Retries**: 429 and 503 always; connection errors, timeouts, 500/502/504 for GETs and for
//!   creates, which always carry an idempotency key, so a retry never creates a second job.
//!   `Retry-After` is honoured; one longer than 60 s is returned instead of slept.
//! * **Polling** decides on [`Job::state`]; `wait()` returns failed jobs instead of failing.
//! * **Uploads** go straight to Google Cloud Storage with exactly the signed headers the API
//!   returned; large files use a resumable session; a 412 from storage means "already uploaded".
//! * **Forward compatibility**: unknown fields are kept in each model's `extra` map; unknown
//!   enum values are kept as strings ([`JobState::Unknown`], [`ErrorCode::Unknown`]).
//!
//! Requests are logged as [`tracing`](https://docs.rs/tracing) events (`framequery.request`,
//! `framequery.request.retry`, `framequery.upload.request`); keys, secrets, bodies and signed-URL
//! query strings are never logged.

mod client;
mod error;
pub mod jobs;
mod json;
mod models;
pub mod process;
pub mod resources;
mod transport;
mod uploads;
pub mod webhooks;

#[cfg(test)]
mod tests;

#[doc(inline)]
pub use client::{Client, ClientBuilder, DEFAULT_BASE_URL, DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT};
#[doc(inline)]
pub use error::{
    ApiError, Error, ErrorCode, ErrorKind, JobCancelledError, JobFailedError, Result, UploadError,
    WaitTimeoutError, WebhookErrorReason, WebhookVerificationError,
};
#[doc(inline)]
pub use jobs::{AudioTrack, JobPage, JobStream, DEFAULT_WAIT_TIMEOUT};
#[doc(inline)]
pub use models::{
    ApiQuota, AudioTrackUploadUrl, Batch, BatchClip, BatchJob, BatchMode, Billing, Format,
    FormatLimits, Formats, Job, JobError, JobFormat, JobState, PriceEstimate, Pricing, PricingTier,
    ProcessResult, ProcessingMode, Quota, RawFormats, Scene, Stage, Stages, Transcript,
    TranscriptSegment, TranscriptTrack, UploadTarget, WebhookDelivery, WebhookEvent,
    WebhookTestResult,
};
#[doc(inline)]
pub use process::Source;
#[doc(inline)]
pub use uploads::{ProgressFn, UploadSource, DEFAULT_CHUNK_SIZE, DEFAULT_RESUMABLE_THRESHOLD};

/// The same type as [`Client`], for code that reads better as `FrameQuery::builder()`.
pub type FrameQuery = Client;

// Rust guideline compliant 2026-02-16
