//! `client.process(source)`: create, wait, fetch results (DESIGN.md section 4).

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::client::Client;
use crate::error::{Error, JobCancelledError, JobFailedError, Result};
use crate::jobs::{
    create_setters, into_future, CreateJob, CreateJobFromUrl, CreateOptions, JobCallback, Jobs,
    UploadOptions, DEFAULT_WAIT_TIMEOUT,
};
use crate::models::{Job, JobState, ProcessResult};
use crate::uploads::UploadSource;

/// What `process()` works on: a URL the server fetches, or something to upload.
#[derive(Debug)]
pub enum Source {
    /// An https URL, fetched by the server.
    Url(String),
    /// A file, bytes or stream, uploaded straight to cloud storage.
    Upload(UploadSource),
}

/// Returns whether `s` starts with `http://` or `https://` (case-insensitive).
fn is_url(s: &str) -> bool {
    let lower = s.get(..8).unwrap_or(s).to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

impl From<&str> for Source {
    /// An http(s) URL, else a file path.
    fn from(s: &str) -> Self {
        if is_url(s) {
            Self::Url(s.to_owned())
        } else {
            Self::Upload(UploadSource::path(s))
        }
    }
}

impl From<String> for Source {
    /// An http(s) URL, else a file path.
    fn from(s: String) -> Self {
        if is_url(&s) {
            Self::Url(s)
        } else {
            Self::Upload(UploadSource::path(s))
        }
    }
}

impl From<&Path> for Source {
    fn from(path: &Path) -> Self {
        Self::Upload(UploadSource::path(path))
    }
}

impl From<PathBuf> for Source {
    fn from(path: PathBuf) -> Self {
        Self::Upload(UploadSource::path(path))
    }
}

impl From<UploadSource> for Source {
    fn from(source: UploadSource) -> Self {
        Self::Upload(source)
    }
}

impl From<Vec<u8>> for Source {
    fn from(bytes: Vec<u8>) -> Self {
        Self::Upload(UploadSource::bytes(bytes))
    }
}

/// Builder of [`Client::process`]; `.await` it or call `.send().await`.
pub struct Process {
    client: Client,
    source: Source,
    opts: CreateOptions,
    upload: UploadOptions,
    download_token: Option<String>,
    provider: Option<String>,
    timeout: Option<Duration>,
    poll_interval: Option<Duration>,
    on_progress: Option<JobCallback>,
}

impl fmt::Debug for Process {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Process")
            .field("source", &self.source)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl Process {
    pub(crate) fn new(client: Client, source: Source) -> Self {
        Self {
            client,
            source,
            opts: CreateOptions::default(),
            upload: UploadOptions::default(),
            download_token: None,
            provider: None,
            timeout: Some(DEFAULT_WAIT_TIMEOUT),
            poll_interval: None,
            on_progress: None,
        }
    }

    create_setters!();

    /// Sets the file name (default: the path's base name or the URL's last segment).
    #[must_use]
    pub fn file_name(mut self, name: impl Into<String>) -> Self {
        self.opts.file_name = Some(name.into());
        self
    }

    /// Sets the size of a stream whose length the source did not give (uploads).
    #[must_use]
    pub fn file_size_bytes(mut self, size: u64) -> Self {
        self.upload.file_size_bytes = Some(size);
        self
    }

    /// Sets a bearer token for the download (URLs; never stored by the server).
    #[must_use]
    pub fn download_token(mut self, token: impl Into<String>) -> Self {
        self.download_token = Some(token.into());
        self
    }

    /// Sets the provider: `gdrive`, `dropbox`, `onedrive` or `box` (URLs).
    #[must_use]
    pub fn provider(mut self, provider: impl Into<String>) -> Self {
        self.provider = Some(provider.into());
        self
    }

    /// Sets the wait deadline (default 2 h).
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

    /// Fixes the polling interval (default adaptive, see [`crate::jobs::WaitForJob::poll_interval`]).
    #[must_use]
    pub fn poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = Some(interval);
        self
    }

    /// Called after every poll.
    #[must_use]
    pub fn on_progress(mut self, f: impl Fn(&Job) + Send + Sync + 'static) -> Self {
        self.on_progress = Some(Arc::new(f));
        self
    }

    /// Called after each acknowledged upload chunk with bytes sent and the total.
    #[must_use]
    pub fn on_upload_progress(
        mut self,
        f: impl Fn(u64, Option<u64>) + Send + Sync + 'static,
    ) -> Self {
        self.upload.on_upload_progress = Some(Arc::new(f));
        self
    }

    /// Sets the resumable chunk size (default 16 MiB; rounded up to a multiple of 256 KiB).
    #[must_use]
    pub fn chunk_size(mut self, size: u64) -> Self {
        self.upload.chunk_size = Some(size);
        self
    }

    /// Sets the size above which a resumable session is used (default 32 MiB).
    #[must_use]
    pub fn resumable_threshold(mut self, size: u64) -> Self {
        self.upload.resumable_threshold = Some(size);
        self
    }

    /// Creates the job, waits for it and fetches its results.
    ///
    /// A stage that did not run (an audio-only file has no scenes; a transcript-only job has no
    /// scenes) gives `None`, not an error.
    ///
    /// # Errors
    ///
    /// Returns [`Error::JobFailed`] (failed or expired, with `code` and `stage`),
    /// [`Error::JobCancelled`], [`Error::WaitTimeout`], [`Error::Upload`], and any API or
    /// connection error.
    pub async fn send(self) -> Result<ProcessResult> {
        let job = match self.source {
            Source::Url(url) => {
                CreateJobFromUrl::from_parts(
                    self.client.clone(),
                    url,
                    self.download_token,
                    self.provider,
                    self.opts,
                )
                .send()
                .await?
            }
            Source::Upload(source) => {
                CreateJob::from_parts(self.client.clone(), source, self.opts, self.upload)
                    .send()
                    .await?
            }
        };
        let jobs = Jobs::new(&self.client);
        let job = jobs
            .wait(job.job_id)
            .options(self.timeout, self.poll_interval, self.on_progress)
            .send()
            .await?;
        match job.state {
            JobState::Cancelled => return Err(Error::JobCancelled(JobCancelledError::new(job))),
            JobState::Completed => {}
            _ => return Err(Error::JobFailed(JobFailedError::new(job))),
        }
        // Both result calls run concurrently; a skipped stage gives None.
        let transcript = async {
            if job.stages.transcript.status == "completed" {
                jobs.transcript(job.job_id.clone()).send().await.map(Some)
            } else {
                Ok(None)
            }
        };
        let scenes = async {
            if job.stages.vision.status == "completed" {
                jobs.scenes(&job.job_id).await.map(Some)
            } else {
                Ok(None)
            }
        };
        let (transcript, scenes) = futures_util::future::join(transcript, scenes).await;
        let (transcript, scenes) = (transcript?, scenes?);
        Ok(ProcessResult {
            job,
            transcript,
            scenes,
        })
    }
}

into_future!(Process, ProcessResult);

// Rust guideline compliant 2026-02-16
