//! `client.jobs()`: create, inspect, wait for, list and cancel jobs; read results.
//!
//! Calls with options return a builder: set what you need, then `.await` it (every builder
//! implements [`IntoFuture`](std::future::IntoFuture)) or call `.send().await`.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use futures_core::Stream;
use serde_json::{Map, Value};

use crate::client::{Client, Spec};
use crate::error::{Error, Result, UploadError, WaitTimeoutError};
use crate::models::{
    metadata_value, put_opt, Format, Job, JobState, ProcessingMode, Scene, Transcript,
};
use crate::transport::percent_encode;
use crate::uploads::{
    round_chunk_size, ProgressFn, UploadSource, DEFAULT_CHUNK_SIZE, DEFAULT_RESUMABLE_THRESHOLD,
};

/// The default `wait()` deadline.
pub const DEFAULT_WAIT_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);

/// First polling interval in seconds when the job reports no ETA (DESIGN.md section 8).
const POLL_INITIAL: f64 = 2.0;
/// Growth of the polling interval per poll.
const POLL_GROWTH: f64 = 1.5;
/// Shortest ETA-derived interval in seconds.
const POLL_MIN: f64 = 2.0;
/// Longest interval in seconds.
const POLL_MAX: f64 = 30.0;

/// Job progress callback (called after every poll).
pub type JobCallback = Arc<dyn Fn(&Job) + Send + Sync>;

macro_rules! into_future {
    ($builder:ty, $output:ty) => {
        impl ::std::future::IntoFuture for $builder {
            type Output = $crate::Result<$output>;
            type IntoFuture = $crate::transport::BoxFuture<'static, $crate::Result<$output>>;

            fn into_future(self) -> Self::IntoFuture {
                Box::pin(self.send())
            }
        }
    };
}

fn job_path(job_id: &str) -> String {
    format!("/jobs/{}", percent_encode(job_id))
}

/// An extra audio track (up to 16) for a job.
///
/// Upload flow ([`Jobs::create`]): [`AudioTrack::file`]; the SDK uploads it before the main file.
/// URL flow ([`Jobs::create_from_url`]): [`AudioTrack::url`].
#[derive(Debug, Default)]
pub struct AudioTrack {
    file: Option<UploadSource>,
    url: Option<String>,
    file_name: Option<String>,
    label: Option<String>,
    sync_mode: Option<String>,
    offset_ms: Option<i64>,
    per_channel_transcription: Option<bool>,
    channels: Option<Vec<u32>>,
    download_token: Option<String>,
}

impl AudioTrack {
    /// A track uploaded from `source` (upload flow).
    #[must_use]
    pub fn file(source: impl Into<UploadSource>) -> Self {
        Self {
            file: Some(source.into()),
            ..Self::default()
        }
    }

    /// A track fetched from `url` (URL flow).
    #[must_use]
    pub fn url(url: impl Into<String>) -> Self {
        Self {
            url: Some(url.into()),
            ..Self::default()
        }
    }

    /// Sets the file name (defaults to the file's base name).
    #[must_use]
    pub fn file_name(mut self, name: impl Into<String>) -> Self {
        self.file_name = Some(name.into());
        self
    }

    /// Sets the label, e.g. `Host`.
    #[must_use]
    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Sets the sync mode: `auto`, `timecode` or `offset`.
    #[must_use]
    pub fn sync_mode(mut self, mode: impl Into<String>) -> Self {
        self.sync_mode = Some(mode.into());
        self
    }

    /// Sets the offset in milliseconds (sync mode `offset`).
    #[must_use]
    pub fn offset_ms(mut self, offset: i64) -> Self {
        self.offset_ms = Some(offset);
        self
    }

    /// Transcribes each channel separately.
    #[must_use]
    pub fn per_channel_transcription(mut self, enabled: bool) -> Self {
        self.per_channel_transcription = Some(enabled);
        self
    }

    /// Selects channels.
    #[must_use]
    pub fn channels(mut self, channels: impl IntoIterator<Item = u32>) -> Self {
        self.channels = Some(channels.into_iter().collect());
        self
    }

    /// Sets a bearer token for the download (URL flow; never stored by the server).
    #[must_use]
    pub fn download_token(mut self, token: impl Into<String>) -> Self {
        self.download_token = Some(token.into());
        self
    }

    fn to_wire(&self, upload: bool) -> Value {
        let mut m = Map::new();
        let name = self.file_name.clone().or_else(|| {
            upload
                .then(|| self.file.as_ref().map(UploadSource::default_file_name))
                .flatten()
        });
        put_opt(&mut m, "fileName", name.as_ref());
        put_opt(&mut m, "url", self.url.as_ref());
        put_opt(&mut m, "downloadToken", self.download_token.as_ref());
        put_opt(&mut m, "syncMode", self.sync_mode.as_ref());
        if let Some(offset) = self.offset_ms {
            m.insert("offsetMs".into(), offset.into());
        }
        put_opt(&mut m, "label", self.label.as_ref());
        if let Some(per_channel) = self.per_channel_transcription {
            m.insert("perChannelTranscription".into(), per_channel.into());
        }
        if let Some(channels) = &self.channels {
            m.insert("channels".into(), channels.clone().into());
        }
        Value::Object(m)
    }
}

/// Options shared by the create calls (and `process()`).
#[derive(Debug, Default)]
pub(crate) struct CreateOptions {
    pub(crate) file_name: Option<String>,
    pub(crate) processing_mode: Option<ProcessingMode>,
    pub(crate) callback_url: Option<String>,
    pub(crate) metadata: Option<HashMap<String, String>>,
    pub(crate) audio_tracks: Vec<AudioTrack>,
    pub(crate) idempotency_key: Option<String>,
}

impl CreateOptions {
    fn body(&self, upload: bool) -> Map<String, Value> {
        let mut m = Map::new();
        if let Some(mode) = self.processing_mode {
            m.insert("processingMode".into(), mode.as_str().into());
        }
        put_opt(&mut m, "callbackUrl", self.callback_url.as_ref());
        if let Some(metadata) = &self.metadata {
            m.insert("metadata".into(), metadata_value(metadata));
        }
        if !self.audio_tracks.is_empty() {
            let tracks: Vec<Value> = self
                .audio_tracks
                .iter()
                .map(|t| t.to_wire(upload))
                .collect();
            m.insert("audioTracks".into(), tracks.into());
        }
        m
    }
}

/// Setters shared by the create builders and `process()` (a builder with an `opts` field).
macro_rules! create_setters {
    () => {
        /// Sets the processing mode (default `all`).
        #[must_use]
        pub fn processing_mode(mut self, mode: $crate::ProcessingMode) -> Self {
            self.opts.processing_mode = Some(mode);
            self
        }

        /// Sets the public HTTPS URL that receives this job's webhooks.
        #[must_use]
        pub fn callback_url(mut self, url: impl Into<String>) -> Self {
            self.opts.callback_url = Some(url.into());
            self
        }

        /// Sets metadata, echoed on every Job, list item and webhook (16 keys, values ≤ 512 chars).
        #[must_use]
        pub fn metadata<K: Into<String>, V: Into<String>>(
            mut self,
            metadata: impl IntoIterator<Item = (K, V)>,
        ) -> Self {
            self.opts.metadata = Some(
                metadata
                    .into_iter()
                    .map(|(k, v)| (k.into(), v.into()))
                    .collect(),
            );
            self
        }

        /// Adds an extra audio track.
        #[must_use]
        pub fn audio_track(mut self, track: $crate::AudioTrack) -> Self {
            self.opts.audio_tracks.push(track);
            self
        }

        /// Sets the idempotency key (default: a fresh UUIDv4 per call, reused on every retry).
        #[must_use]
        pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
            self.opts.idempotency_key = Some(key.into());
            self
        }
    };
}

/// `client.jobs()`.
#[derive(Debug, Clone, Copy)]
pub struct Jobs<'a> {
    client: &'a Client,
}

impl<'a> Jobs<'a> {
    pub(crate) fn new(client: &'a Client) -> Self {
        Self { client }
    }

    /// Creates a job and uploads `file` straight to Google Cloud Storage.
    ///
    /// `file` is a path (`&str`, `PathBuf`), bytes, or an [`UploadSource`]. The returned job is the
    /// create response (state `awaiting_upload`); processing starts once the upload lands.
    #[must_use]
    pub fn create(&self, file: impl Into<UploadSource>) -> CreateJob {
        CreateJob {
            client: self.client.clone(),
            source: file.into(),
            file_size_bytes: None,
            opts: CreateOptions::default(),
            on_upload_progress: None,
            chunk_size: None,
            resumable_threshold: None,
        }
    }

    /// `POST /jobs` without uploading: `job.upload` holds the signed targets for your own tooling.
    #[must_use]
    pub fn create_upload(&self, file_name: impl Into<String>) -> CreateUpload {
        CreateUpload {
            client: self.client.clone(),
            opts: CreateOptions {
                file_name: Some(file_name.into()),
                ..CreateOptions::default()
            },
            file_size_bytes: None,
        }
    }

    /// `POST /jobs/from-url`: the server fetches the media (state `queued`).
    #[must_use]
    pub fn create_from_url(&self, url: impl Into<String>) -> CreateJobFromUrl {
        CreateJobFromUrl {
            client: self.client.clone(),
            url: url.into(),
            download_token: None,
            provider: None,
            opts: CreateOptions::default(),
        }
    }

    /// `GET /jobs/{id}` with `include=none` (polls stay small; results have typed endpoints).
    #[must_use]
    pub fn get(&self, job_id: impl Into<String>) -> GetJob {
        GetJob {
            client: self.client.clone(),
            job_id: job_id.into(),
            include: None,
        }
    }

    /// `GET /jobs`: the first page with [`ListJobs::send`], or every job with
    /// [`ListJobs::into_stream`].
    #[must_use]
    pub fn list(&self) -> ListJobs {
        ListJobs {
            client: self.client.clone(),
            query: ListQuery::default(),
        }
    }

    /// Polls the job until it is terminal (see [`WaitForJob`]).
    #[must_use]
    pub fn wait(&self, job_id: impl Into<String>) -> WaitForJob {
        WaitForJob {
            client: self.client.clone(),
            job_id: job_id.into(),
            timeout: Some(DEFAULT_WAIT_TIMEOUT),
            poll_interval: None,
            on_progress: None,
        }
    }

    /// `POST /jobs/{id}/cancel`. Completed stages stay charged and readable.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::Conflict`] (`JOB_NOT_CANCELLABLE`) for a finished job, and any
    /// API or connection error.
    pub async fn cancel(&self, job_id: &str) -> Result<Job> {
        let (data, request_id) = self
            .client
            .data(Spec::post(format!("{}/cancel", job_path(job_id)), None))
            .await?;
        Ok(Job::parse(data, request_id))
    }

    /// `GET /jobs/{id}/transcript` as a [`Transcript`] (see [`GetTranscript`]).
    #[must_use]
    pub fn transcript(&self, job_id: impl Into<String>) -> GetTranscript {
        GetTranscript {
            client: self.client.clone(),
            job_id: job_id.into(),
            track: None,
        }
    }

    /// The transcript rendered by the server as SRT, WebVTT or plain text.
    #[must_use]
    pub fn transcript_text(&self, job_id: impl Into<String>, format: Format) -> GetTranscriptText {
        GetTranscriptText {
            client: self.client.clone(),
            job_id: job_id.into(),
            format,
            track: None,
        }
    }

    /// `GET /jobs/{id}/scenes`: detected scenes with captions (empty when there are no cuts).
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::ResultsNotReady`] (try again later),
    /// [`crate::ErrorKind::ResultsUnavailable`] (never coming), and any API or connection error.
    pub async fn scenes(&self, job_id: &str) -> Result<Vec<Scene>> {
        let (mut data, _) = self
            .client
            .data(Spec::get(format!("{}/scenes", job_path(job_id))))
            .await?;
        Ok(data
            .obj_list("scenes")
            .into_iter()
            .map(Scene::parse)
            .collect())
    }
}

/// Builder of [`Jobs::create`].
pub struct CreateJob {
    client: Client,
    source: UploadSource,
    file_size_bytes: Option<u64>,
    opts: CreateOptions,
    on_upload_progress: Option<ProgressFn>,
    chunk_size: Option<u64>,
    resumable_threshold: Option<u64>,
}

impl fmt::Debug for CreateJob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateJob")
            .field("source", &self.source)
            .finish_non_exhaustive()
    }
}

impl CreateJob {
    create_setters!();

    /// Sets the file name (default: the path's base name, else `upload.bin`).
    #[must_use]
    pub fn file_name(mut self, name: impl Into<String>) -> Self {
        self.opts.file_name = Some(name.into());
        self
    }

    /// Sets the size of a stream whose length the source did not give.
    #[must_use]
    pub fn file_size_bytes(mut self, size: u64) -> Self {
        self.file_size_bytes = Some(size);
        self
    }

    /// Called after each chunk storage acknowledges, with bytes sent and the total.
    #[must_use]
    pub fn on_upload_progress(
        mut self,
        f: impl Fn(u64, Option<u64>) + Send + Sync + 'static,
    ) -> Self {
        self.on_upload_progress = Some(Arc::new(f));
        self
    }

    /// Sets the resumable chunk size (default 16 MiB; rounded up to a multiple of 256 KiB).
    #[must_use]
    pub fn chunk_size(mut self, size: u64) -> Self {
        self.chunk_size = Some(size);
        self
    }

    /// Sets the size above which a resumable session is used (default 32 MiB).
    #[must_use]
    pub fn resumable_threshold(mut self, size: u64) -> Self {
        self.resumable_threshold = Some(size);
        self
    }

    pub(crate) fn from_parts(
        client: Client,
        source: UploadSource,
        opts: CreateOptions,
        upload: UploadOptions,
    ) -> Self {
        Self {
            client,
            source,
            file_size_bytes: upload.file_size_bytes,
            opts,
            on_upload_progress: upload.on_upload_progress,
            chunk_size: upload.chunk_size,
            resumable_threshold: upload.resumable_threshold,
        }
    }

    /// Creates the job and uploads the file.
    ///
    /// # Errors
    ///
    /// Returns an API error from the create call, or [`Error::Upload`] when the source cannot be
    /// read or storage rejects the upload.
    pub async fn send(self) -> Result<Job> {
        let file_name = self
            .opts
            .file_name
            .clone()
            .unwrap_or_else(|| self.source.default_file_name());
        let mut src = self.source.open(self.file_size_bytes).await?;
        let mut body = self.opts.body(true);
        body.insert("fileName".into(), file_name.into());
        if let Some(size) = src.size() {
            body.insert("fileSizeBytes".into(), size.into());
        }
        let spec = Spec::post("/jobs", Some(body)).idempotent(self.opts.idempotency_key.clone());
        let (data, request_id) = self.client.data(spec).await?;
        let job = Job::parse(data, request_id);
        let Some(target) = job.upload.clone() else {
            // A replayed create (same idempotency key) whose upload URLs expired.
            let current = self.client.jobs().get(&job.job_id).await?;
            if matches!(current.state, JobState::AwaitingUpload | JobState::Expired) {
                return Err(UploadError::new(
                    format!(
                        "the upload URLs of job {} have expired; \
                         create a new job with a new idempotency key",
                        job.job_id
                    ),
                    None,
                    0,
                )
                .into());
            }
            return Ok(current);
        };
        // Audio tracks first: processing starts when the main upload lands.
        let urls: HashMap<i64, String> = target
            .audio_track_upload_urls
            .iter()
            .map(|u| (u.index, u.upload_url.clone()))
            .collect();
        for (index, track) in self.opts.audio_tracks.into_iter().enumerate() {
            let Some(file) = track.file else { continue };
            let Some(url) = urls.get(&(index as i64)) else {
                return Err(UploadError::new(
                    format!("the create response carried no upload URL for audio track {index}"),
                    None,
                    0,
                )
                .into());
            };
            let mut track_src = file.open(None).await?;
            self.client
                .upload_single(url, &target.audio_upload_headers, &mut track_src, None)
                .await?;
        }
        let chunk = self.chunk_size.map_or(DEFAULT_CHUNK_SIZE, round_chunk_size);
        let threshold = self
            .resumable_threshold
            .unwrap_or(DEFAULT_RESUMABLE_THRESHOLD);
        self.client
            .upload(
                &target.url,
                target.resumable_url.as_deref(),
                &target.headers,
                &mut src,
                chunk,
                threshold,
                self.on_upload_progress.as_ref(),
            )
            .await?;
        Ok(job)
    }
}

into_future!(CreateJob, Job);

/// Upload options of `process()`.
#[derive(Default)]
pub(crate) struct UploadOptions {
    pub(crate) file_size_bytes: Option<u64>,
    pub(crate) on_upload_progress: Option<ProgressFn>,
    pub(crate) chunk_size: Option<u64>,
    pub(crate) resumable_threshold: Option<u64>,
}

/// Builder of [`Jobs::create_upload`].
pub struct CreateUpload {
    client: Client,
    opts: CreateOptions,
    file_size_bytes: Option<u64>,
}

impl fmt::Debug for CreateUpload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateUpload")
            .field("file_name", &self.opts.file_name)
            .finish_non_exhaustive()
    }
}

impl CreateUpload {
    create_setters!();

    /// Sets the file size, so an oversize file fails at once with 413.
    #[must_use]
    pub fn file_size_bytes(mut self, size: u64) -> Self {
        self.file_size_bytes = Some(size);
        self
    }

    /// Sends `POST /jobs`.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn send(self) -> Result<Job> {
        let mut body = Map::new();
        put_opt(&mut body, "fileName", self.opts.file_name.as_ref());
        if let Some(size) = self.file_size_bytes {
            body.insert("fileSizeBytes".into(), size.into());
        }
        body.extend(self.opts.body(true));
        let spec = Spec::post("/jobs", Some(body)).idempotent(self.opts.idempotency_key);
        let (data, request_id) = self.client.data(spec).await?;
        Ok(Job::parse(data, request_id))
    }
}

into_future!(CreateUpload, Job);

/// Builder of [`Jobs::create_from_url`].
pub struct CreateJobFromUrl {
    client: Client,
    url: String,
    download_token: Option<String>,
    provider: Option<String>,
    opts: CreateOptions,
}

impl fmt::Debug for CreateJobFromUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateJobFromUrl")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

impl CreateJobFromUrl {
    create_setters!();

    /// Sets the file name (default: the URL's last segment).
    #[must_use]
    pub fn file_name(mut self, name: impl Into<String>) -> Self {
        self.opts.file_name = Some(name.into());
        self
    }

    /// Sets a bearer token for the download (never stored by the server).
    #[must_use]
    pub fn download_token(mut self, token: impl Into<String>) -> Self {
        self.download_token = Some(token.into());
        self
    }

    /// Sets the provider: `gdrive`, `dropbox`, `onedrive` or `box`.
    #[must_use]
    pub fn provider(mut self, provider: impl Into<String>) -> Self {
        self.provider = Some(provider.into());
        self
    }

    pub(crate) fn from_parts(
        client: Client,
        url: String,
        download_token: Option<String>,
        provider: Option<String>,
        opts: CreateOptions,
    ) -> Self {
        Self {
            client,
            url,
            download_token,
            provider,
            opts,
        }
    }

    /// Sends `POST /jobs/from-url`.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error (`INVALID_URL`, `URL_NOT_ALLOWED`, ...).
    pub async fn send(self) -> Result<Job> {
        let mut body = Map::new();
        body.insert("url".into(), self.url.clone().into());
        put_opt(&mut body, "fileName", self.opts.file_name.as_ref());
        put_opt(&mut body, "downloadToken", self.download_token.as_ref());
        put_opt(&mut body, "provider", self.provider.as_ref());
        body.extend(self.opts.body(false));
        let spec = Spec::post("/jobs/from-url", Some(body)).idempotent(self.opts.idempotency_key);
        let (data, request_id) = self.client.data(spec).await?;
        Ok(Job::parse(data, request_id))
    }
}

into_future!(CreateJobFromUrl, Job);

/// Builder of [`Jobs::get`].
#[derive(Debug)]
pub struct GetJob {
    client: Client,
    job_id: String,
    include: Option<String>,
}

impl GetJob {
    /// Embeds results: a comma list of `scenes`, `transcript` (readable through `job.extra`).
    #[must_use]
    pub fn include(mut self, include: impl Into<String>) -> Self {
        self.include = Some(include.into());
        self
    }

    /// Sends `GET /jobs/{id}`.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::NotFound`] for an unknown job, and any API or connection error.
    pub async fn send(self) -> Result<Job> {
        let include = self
            .include
            .filter(|i| !i.is_empty())
            .unwrap_or_else(|| "none".to_owned());
        let spec = Spec::get(job_path(&self.job_id)).query("include", include);
        let (data, request_id) = self.client.data(spec).await?;
        Ok(Job::parse(data, request_id))
    }
}

into_future!(GetJob, Job);

#[derive(Debug, Clone, Default)]
struct ListQuery {
    state: Option<JobState>,
    limit: Option<u32>,
    cursor: Option<String>,
}

impl ListQuery {
    fn spec(&self, cursor: Option<&str>) -> Spec {
        let mut spec = Spec::get("/jobs");
        if let Some(state) = &self.state {
            spec = spec.query("state", state.as_str());
        }
        if let Some(limit) = self.limit {
            spec = spec.query("limit", limit.to_string());
        }
        if let Some(cursor) = cursor {
            spec = spec.query("cursor", cursor);
        }
        spec
    }
}

async fn fetch_page(client: &Client, query: &ListQuery, cursor: Option<&str>) -> Result<JobPage> {
    let (items, mut top) = client.data_list(query.spec(cursor)).await?;
    Ok(JobPage {
        data: items.into_iter().map(|o| Job::parse(o, None)).collect(),
        has_more: top.opt_bool("hasMore").unwrap_or(false),
        next_cursor: top.opt_string("nextCursor").filter(|c| !c.is_empty()),
        request_id: top.opt_string("requestId"),
        client: client.clone(),
        query: query.clone(),
    })
}

/// Builder of [`Jobs::list`].
#[derive(Debug)]
pub struct ListJobs {
    client: Client,
    query: ListQuery,
}

impl ListJobs {
    /// Filters by state.
    #[must_use]
    pub fn state(mut self, state: JobState) -> Self {
        self.query.state = Some(state);
        self
    }

    /// Sets the page size (1-100; server default 20).
    #[must_use]
    pub fn limit(mut self, limit: u32) -> Self {
        self.query.limit = Some(limit);
        self
    }

    /// Starts at a page other than the first (a previous page's `next_cursor`).
    #[must_use]
    pub fn cursor(mut self, cursor: impl Into<String>) -> Self {
        self.query.cursor = Some(cursor.into());
        self
    }

    /// Fetches the first page.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn send(self) -> Result<JobPage> {
        fetch_page(&self.client, &self.query, self.query.cursor.as_deref()).await
    }

    /// Walks every job of every page, fetching pages lazily.
    ///
    /// Continues while `hasMore` is true, even through short or empty pages. An error is the last
    /// item.
    ///
    /// # Examples
    ///
    /// ```no_run
    /// # async fn run(client: framequery::Client) -> framequery::Result<()> {
    /// use framequery::JobState;
    /// let mut jobs = client.jobs().list().state(JobState::Completed).into_stream();
    /// while let Some(job) = jobs.next().await {
    ///     println!("{}", job?.job_id);
    /// }
    /// # Ok(())
    /// # }
    /// ```
    #[must_use]
    pub fn into_stream(self) -> JobStream {
        enum Next {
            Fetch(Option<String>),
            Done,
        }
        struct State {
            client: Client,
            query: ListQuery,
            pending: VecDeque<Job>,
            next: Next,
        }
        let cursor = self.query.cursor.clone();
        let state = State {
            client: self.client,
            query: self.query,
            pending: VecDeque::new(),
            next: Next::Fetch(cursor),
        };
        let stream = futures_util::stream::unfold(state, |mut st| async move {
            loop {
                if let Some(job) = st.pending.pop_front() {
                    return Some((Ok(job), st));
                }
                let Next::Fetch(cursor) = std::mem::replace(&mut st.next, Next::Done) else {
                    return None;
                };
                match fetch_page(&st.client, &st.query, cursor.as_deref()).await {
                    Ok(page) => {
                        if page.has_next_page() {
                            st.next = Next::Fetch(page.next_cursor.clone());
                        }
                        st.pending = page.data.into();
                    }
                    Err(e) => return Some((Err(e), st)),
                }
            }
        });
        JobStream {
            inner: Box::pin(stream),
        }
    }
}

into_future!(ListJobs, JobPage);

/// One page of [`Jobs::list`], newest first.
#[non_exhaustive]
pub struct JobPage {
    /// This page's jobs.
    pub data: Vec<Job>,
    /// Whether another page exists (pages may be short or empty while this is true).
    pub has_more: bool,
    /// The cursor of the next page.
    pub next_cursor: Option<String>,
    /// The request id of the response.
    pub request_id: Option<String>,
    client: Client,
    query: ListQuery,
}

impl fmt::Debug for JobPage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JobPage")
            .field("data", &self.data.len())
            .field("has_more", &self.has_more)
            .field("next_cursor", &self.next_cursor)
            .field("request_id", &self.request_id)
            .finish_non_exhaustive()
    }
}

impl JobPage {
    /// Returns whether [`JobPage::next_page`] will fetch another page.
    #[must_use]
    pub fn has_next_page(&self) -> bool {
        self.has_more && self.next_cursor.is_some()
    }

    /// Fetches the next page with the same filters, or `None` after the last page.
    ///
    /// # Errors
    ///
    /// Returns any API or connection error.
    pub async fn next_page(&self) -> Result<Option<JobPage>> {
        if !self.has_next_page() {
            return Ok(None);
        }
        fetch_page(&self.client, &self.query, self.next_cursor.as_deref())
            .await
            .map(Some)
    }
}

/// Every job of every page (from [`ListJobs::into_stream`]).
///
/// A [`Stream`] of `Result<Job>`; [`JobStream::next`] works without importing a stream trait.
pub struct JobStream {
    inner: Pin<Box<dyn Stream<Item = Result<Job>> + Send>>,
}

impl fmt::Debug for JobStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JobStream")
    }
}

impl JobStream {
    /// Returns the next job, `None` after the last one.
    pub async fn next(&mut self) -> Option<Result<Job>> {
        std::future::poll_fn(|cx| self.inner.as_mut().poll_next(cx)).await
    }
}

impl Stream for JobStream {
    type Item = Result<Job>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.inner.as_mut().poll_next(cx)
    }
}

/// Builder of [`Jobs::wait`].
///
/// Polls `GET /jobs/{id}?include=none` until the job is terminal and returns it. It never fails
/// for `failed`, `cancelled` or `expired` jobs: branch on `job.state` (a failed job's completed
/// stages stay readable). At the deadline it returns [`Error::WaitTimeout`] with the last job.
pub struct WaitForJob {
    client: Client,
    job_id: String,
    timeout: Option<Duration>,
    poll_interval: Option<Duration>,
    on_progress: Option<JobCallback>,
}

impl fmt::Debug for WaitForJob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WaitForJob")
            .field("job_id", &self.job_id)
            .field("timeout", &self.timeout)
            .field("poll_interval", &self.poll_interval)
            .finish_non_exhaustive()
    }
}

impl WaitForJob {
    /// Sets the deadline (default 2 h).
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// Waits without a deadline.
    #[must_use]
    pub fn no_timeout(mut self) -> Self {
        self.timeout = None;
        self
    }

    /// Fixes the polling interval.
    ///
    /// By default it is `clamp(eta / 3, 2 s, 30 s)` when the job reports an ETA, else 2 s growing
    /// 1.5x per poll up to 30 s.
    #[must_use]
    pub fn poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = Some(interval);
        self
    }

    /// Called after every poll, including the terminal one.
    #[must_use]
    pub fn on_progress(mut self, f: impl Fn(&Job) + Send + Sync + 'static) -> Self {
        self.on_progress = Some(Arc::new(f));
        self
    }

    pub(crate) fn options(
        mut self,
        timeout: Option<Duration>,
        poll_interval: Option<Duration>,
        on_progress: Option<JobCallback>,
    ) -> Self {
        self.timeout = timeout;
        self.poll_interval = poll_interval;
        self.on_progress = on_progress;
        self
    }

    /// Polls until the job is terminal.
    ///
    /// # Errors
    ///
    /// Returns [`Error::WaitTimeout`] at the deadline, [`crate::ErrorKind::NotFound`] for an unknown
    /// job, and any API or connection error that survives the retries.
    pub async fn send(self) -> Result<Job> {
        let clock = &self.client.inner.clock;
        let deadline = self.timeout.map(|t| clock.now() + t);
        let mut sleeps: i32 = 0;
        loop {
            let job = Jobs::new(&self.client)
                .get(self.job_id.clone())
                .send()
                .await?;
            if let Some(callback) = &self.on_progress {
                callback(&job);
            }
            if job.is_terminal() {
                return Ok(job);
            }
            let now = clock.now();
            if let Some(deadline) = deadline {
                if now >= deadline {
                    return Err(Error::WaitTimeout(WaitTimeoutError::new(
                        job,
                        self.timeout.unwrap_or_default(),
                    )));
                }
            }
            let mut interval = next_poll_interval(&job, self.poll_interval, sleeps);
            if let Some(deadline) = deadline {
                interval = interval.min(deadline.saturating_sub(now));
            }
            sleeps = sleeps.saturating_add(1);
            clock.sleep(interval).await;
        }
    }
}

into_future!(WaitForJob, Job);

fn next_poll_interval(job: &Job, fixed: Option<Duration>, sleeps: i32) -> Duration {
    if let Some(fixed) = fixed {
        return fixed;
    }
    if let Some(eta) = job.estimated_completion_time_seconds.filter(|e| *e > 0) {
        return Duration::from_secs_f64((eta as f64 / 3.0).clamp(POLL_MIN, POLL_MAX));
    }
    Duration::from_secs_f64(POLL_MAX.min(POLL_INITIAL * POLL_GROWTH.powi(sleeps.min(64))))
}

/// Builder of [`Jobs::transcript`].
#[derive(Debug)]
pub struct GetTranscript {
    client: Client,
    job_id: String,
    track: Option<u32>,
}

impl GetTranscript {
    /// Selects one audio track of a multi-track job.
    #[must_use]
    pub fn track(mut self, track: u32) -> Self {
        self.track = Some(track);
        self
    }

    /// Sends `GET /jobs/{id}/transcript`.
    ///
    /// # Errors
    ///
    /// Returns [`crate::ErrorKind::ResultsNotReady`] (retry after `retry_after`),
    /// [`crate::ErrorKind::ResultsUnavailable`] (see `reason`; never retry), and any API or
    /// connection error.
    pub async fn send(self) -> Result<Transcript> {
        let mut spec = Spec::get(format!("{}/transcript", job_path(&self.job_id)));
        if let Some(track) = self.track {
            spec = spec.query("track", track.to_string());
        }
        let (data, request_id) = self.client.data(spec).await?;
        Ok(Transcript::parse(data, request_id))
    }
}

into_future!(GetTranscript, Transcript);

/// Builder of [`Jobs::transcript_text`].
#[derive(Debug)]
pub struct GetTranscriptText {
    client: Client,
    job_id: String,
    format: Format,
    track: Option<u32>,
}

impl GetTranscriptText {
    /// Selects one audio track (required for multi-track jobs).
    #[must_use]
    pub fn track(mut self, track: u32) -> Self {
        self.track = Some(track);
        self
    }

    /// Sends `GET /jobs/{id}/transcript?format=...` and returns the text.
    ///
    /// # Errors
    ///
    /// Returns the same errors as [`GetTranscript::send`], plus
    /// [`crate::ErrorKind::InvalidRequest`] for a multi-track job without a track.
    pub async fn send(self) -> Result<String> {
        let mut spec = Spec::get(format!("{}/transcript", job_path(&self.job_id)))
            .query("format", self.format.as_str());
        if let Some(track) = self.track {
            spec = spec.query("track", track.to_string());
        }
        let response = self.client.execute(spec).await?;
        Ok(String::from_utf8_lossy(&response.body).into_owned())
    }
}

into_future!(GetTranscriptText, String);

pub(crate) use {create_setters, into_future};

// Rust guideline compliant 2026-02-16
