//! `client.batches()`, `client.pricing()`, `client.formats()`, `client.quota()` and
//! `client.webhooks()`.

use std::collections::HashMap;
use std::fmt;

use serde_json::{Map, Value};

use crate::client::{format_number, Client, Spec};
use crate::error::Result;
use crate::jobs::into_future;
use crate::models::{
    metadata_value, put_opt, Batch, BatchClip, BatchMode, Formats as FormatList, PriceEstimate,
    Pricing as PriceTable, ProcessingMode, Quota as Balance, WebhookDelivery, WebhookEvent,
    WebhookTestResult,
};
use crate::webhooks::{self, Headers, VerifyOptions};

/// `client.batches()`.
#[derive(Debug, Clone, Copy)]
pub struct Batches<'a> {
    client: &'a Client,
}

impl<'a> Batches<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    /// `POST /jobs/batch`: up to 100 URL clips in one request (see [`CreateBatch`]).
    #[must_use]
    pub fn create(&self, clips: impl IntoIterator<Item = BatchClip>) -> CreateBatch {
        CreateBatch {
            client: self.client.clone(),
            clips: clips.into_iter().collect(),
            mode: BatchMode::Independent,
            processing_mode: None,
            callback_url: None,
            metadata: None,
            idempotency_key: None,
        }
    }
}

/// Builder of [`Batches::create`].
pub struct CreateBatch {
    client: Client,
    clips: Vec<BatchClip>,
    mode: BatchMode,
    processing_mode: Option<ProcessingMode>,
    callback_url: Option<String>,
    metadata: Option<HashMap<String, String>>,
    idempotency_key: Option<String>,
}

impl fmt::Debug for CreateBatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateBatch")
            .field("clips", &self.clips.len())
            .field("mode", &self.mode)
            .finish_non_exhaustive()
    }
}

impl CreateBatch {
    /// Sets the mode: one job per clip (default) or one continuous job.
    #[must_use]
    pub fn mode(mut self, mode: BatchMode) -> Self {
        self.mode = mode;
        self
    }

    /// Sets the processing mode of every job.
    #[must_use]
    pub fn processing_mode(mut self, mode: ProcessingMode) -> Self {
        self.processing_mode = Some(mode);
        self
    }

    /// Sets the public HTTPS URL that receives the jobs' webhooks.
    #[must_use]
    pub fn callback_url(mut self, url: impl Into<String>) -> Self {
        self.callback_url = Some(url.into());
        self
    }

    /// Sets batch-level metadata (merged under per-clip metadata).
    #[must_use]
    pub fn metadata<K: Into<String>, V: Into<String>>(
        mut self,
        metadata: impl IntoIterator<Item = (K, V)>,
    ) -> Self {
        self.metadata = Some(
            metadata
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
        );
        self
    }

    /// Sets the idempotency key (default: a fresh UUIDv4 per call, reused on every retry).
    #[must_use]
    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }

    /// Sends `POST /jobs/batch`.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error. A clip whose job could not be created is a failed
    /// item in the batch, not an error.
    pub async fn send(self) -> Result<Batch> {
        let mut body = Map::new();
        body.insert(
            "clips".into(),
            Value::Array(self.clips.iter().map(BatchClip::to_wire).collect()),
        );
        body.insert("mode".into(), self.mode.as_str().into());
        if let Some(mode) = self.processing_mode {
            body.insert("processingMode".into(), mode.as_str().into());
        }
        put_opt(&mut body, "callbackUrl", self.callback_url.as_ref());
        if let Some(metadata) = &self.metadata {
            body.insert("metadata".into(), metadata_value(metadata));
        }
        let spec = Spec::post("/jobs/batch", Some(body)).idempotent(self.idempotency_key);
        let (data, request_id) = self.client.data(spec).await?;
        Ok(Batch::parse(data, request_id))
    }
}

into_future!(CreateBatch, Batch);

/// `client.pricing()`. Its endpoints need no API key and never send one.
#[derive(Debug, Clone, Copy)]
pub struct Pricing<'a> {
    client: &'a Client,
}

impl<'a> Pricing<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    /// `GET /pricing`: the live price table (US cents per footage-hour).
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn get(&self) -> Result<PriceTable> {
        let (data, request_id) = self.client.data(Spec::get("/pricing").keyless()).await?;
        Ok(PriceTable::parse(data, request_id))
    }

    /// `GET /pricing/estimate`: the exact charge for one job of `duration_seconds`.
    #[must_use]
    pub fn estimate(&self, duration_seconds: f64) -> Estimate {
        Estimate {
            client: self.client.clone(),
            duration_seconds,
            processing_mode: None,
            tier: None,
            audio_tracks: None,
            prior_usage_seconds: None,
        }
    }
}

/// Builder of [`Pricing::estimate`].
#[derive(Debug)]
pub struct Estimate {
    client: Client,
    duration_seconds: f64,
    processing_mode: Option<ProcessingMode>,
    tier: Option<String>,
    audio_tracks: Option<u32>,
    prior_usage_seconds: Option<u64>,
}

impl Estimate {
    /// Sets the processing mode (sent as the `mode` query parameter; default `all`).
    #[must_use]
    pub fn processing_mode(mut self, mode: ProcessingMode) -> Self {
        self.processing_mode = Some(mode);
        self
    }

    /// Sets the tier: `standard` (default) or `raw`.
    #[must_use]
    pub fn tier(mut self, tier: impl Into<String>) -> Self {
        self.tier = Some(tier.into());
        self
    }

    /// Sets the number of transcribed audio tracks (default 1).
    #[must_use]
    pub fn audio_tracks(mut self, tracks: u32) -> Self {
        self.audio_tracks = Some(tracks);
        self
    }

    /// Sets the billable seconds already used this UTC month, for volume pricing.
    #[must_use]
    pub fn prior_usage_seconds(mut self, seconds: u64) -> Self {
        self.prior_usage_seconds = Some(seconds);
        self
    }

    /// Sends `GET /pricing/estimate`.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::InvalidRequest`] for an out-of-range duration, and any API or
    /// connection error.
    pub async fn send(self) -> Result<PriceEstimate> {
        let mut spec = Spec::get("/pricing/estimate")
            .keyless()
            .query("durationSeconds", format_number(self.duration_seconds));
        if let Some(mode) = self.processing_mode {
            spec = spec.query("mode", mode.as_str());
        }
        if let Some(tier) = self.tier {
            spec = spec.query("tier", tier);
        }
        if let Some(tracks) = self.audio_tracks {
            spec = spec.query("audioTracks", tracks.to_string());
        }
        if let Some(prior) = self.prior_usage_seconds {
            spec = spec.query("priorUsageSeconds", prior.to_string());
        }
        let (data, request_id) = self.client.data(spec).await?;
        Ok(PriceEstimate::parse(data, request_id))
    }
}

into_future!(Estimate, PriceEstimate);

/// `client.formats()`. Its endpoint needs no API key and never sends one.
#[derive(Debug, Clone, Copy)]
pub struct Formats<'a> {
    client: &'a Client,
}

impl<'a> Formats<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    /// `GET /formats`: accepted formats and size limits.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn list(&self) -> Result<FormatList> {
        let (data, request_id) = self.client.data(Spec::get("/formats").keyless()).await?;
        Ok(FormatList::parse(data, request_id))
    }
}

/// `client.quota()`.
#[derive(Debug, Clone, Copy)]
pub struct Quota<'a> {
    client: &'a Client,
}

impl<'a> Quota<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    /// `GET /quota`: credits and usage.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::Authentication`] without a key, and any API or connection error.
    pub async fn get(&self) -> Result<Balance> {
        let (data, request_id) = self.client.data(Spec::get("/quota")).await?;
        Ok(Balance::parse(data, request_id))
    }
}

/// `client.webhooks()`: verify deliveries with the client's webhook secret, read the delivery log.
#[derive(Debug, Clone, Copy)]
pub struct Webhooks<'a> {
    client: &'a Client,
}

impl<'a> Webhooks<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    fn secret(&self) -> &str {
        self.client
            .inner
            .webhook_secret
            .as_deref()
            .unwrap_or_default()
    }

    /// Verifies a delivery with the client's webhook secret (see [`webhooks::verify`]).
    ///
    /// # Errors
    ///
    /// Returns [`crate::Error::WebhookVerification`] when the delivery is not genuine.
    pub fn verify(&self, payload: &[u8], headers: &impl Headers) -> Result<()> {
        webhooks::verify(payload, headers, self.secret())
    }

    /// Verifies, then parses a delivery with the client's webhook secret (see [`webhooks::unwrap`]).
    ///
    /// # Errors
    ///
    /// Returns [`crate::Error::WebhookVerification`] when the delivery is not genuine.
    pub fn unwrap(&self, payload: &[u8], headers: &impl Headers) -> Result<WebhookEvent> {
        webhooks::unwrap(payload, headers, self.secret())
    }

    /// [`Webhooks::verify`] with explicit options (tolerance, a fixed "now").
    ///
    /// # Errors
    ///
    /// Returns [`crate::Error::WebhookVerification`] when the delivery is not genuine.
    pub fn verify_with(
        &self,
        payload: &[u8],
        headers: &impl Headers,
        options: &VerifyOptions,
    ) -> Result<()> {
        webhooks::verify_with(payload, headers, self.secret(), options)
    }

    /// [`Webhooks::unwrap`] with explicit options (tolerance, a fixed "now").
    ///
    /// # Errors
    ///
    /// Returns [`crate::Error::WebhookVerification`] when the delivery is not genuine.
    pub fn unwrap_with(
        &self,
        payload: &[u8],
        headers: &impl Headers,
        options: &VerifyOptions,
    ) -> Result<WebhookEvent> {
        webhooks::unwrap_with(payload, headers, self.secret(), options)
    }

    /// `GET /webhooks/deliveries`: the last 100 deliveries, newest first (see [`ListDeliveries`]).
    #[must_use]
    pub fn list_deliveries(&self) -> ListDeliveries {
        ListDeliveries {
            client: self.client.clone(),
            job_id: None,
        }
    }

    /// `POST /webhooks/test`: sends a signed `webhook.test` event to `url`.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::InvalidRequest`] for a non-HTTPS URL, and any API or connection
    /// error. An unreachable receiver is a result with `delivered == false`, not an error.
    pub async fn send_test(&self, url: &str) -> Result<WebhookTestResult> {
        let mut body = Map::new();
        body.insert("url".into(), url.into());
        let (data, request_id) = self
            .client
            .data(Spec::post("/webhooks/test", Some(body)))
            .await?;
        Ok(WebhookTestResult::parse(data, request_id))
    }
}

/// Builder of [`Webhooks::list_deliveries`].
#[derive(Debug)]
pub struct ListDeliveries {
    client: Client,
    job_id: Option<String>,
}

impl ListDeliveries {
    /// Restricts the log to one job.
    #[must_use]
    pub fn job_id(mut self, job_id: impl Into<String>) -> Self {
        self.job_id = Some(job_id.into());
        self
    }

    /// Sends `GET /webhooks/deliveries`.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn send(self) -> Result<Vec<WebhookDelivery>> {
        let mut spec = Spec::get("/webhooks/deliveries");
        if let Some(job_id) = self.job_id {
            spec = spec.query("jobId", job_id);
        }
        let (items, _) = self.client.data_list(spec).await?;
        Ok(items.into_iter().map(WebhookDelivery::parse).collect())
    }
}

into_future!(ListDeliveries, Vec<WebhookDelivery>);

// Rust guideline compliant 2026-02-16
