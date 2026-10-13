//! Direct uploads to Google Cloud Storage (DESIGN.md section 9).
//!
//! The signed headers the API returned are sent verbatim on the single `PUT` and on the
//! resumable session start, never on chunk requests; nothing else from the client (API key,
//! default headers) reaches storage. Sources are never read whole: paths are read range by range,
//! streams keep at most one chunk plus one byte buffered.

use std::collections::HashMap;
use std::fmt;
use std::io::{self, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::HeaderMap;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt};

use crate::client::{user_agent, Client};
use crate::error::{header_str, Result, UploadError};
use crate::transport::{Body, BodyStream, Request, TransportError};

/// Default resumable chunk size (a multiple of 256 KiB, as storage requires).
pub const DEFAULT_CHUNK_SIZE: u64 = 16 * 1024 * 1024;

/// Default size above which a resumable session is used.
pub const DEFAULT_RESUMABLE_THRESHOLD: u64 = 32 * 1024 * 1024;

/// Storage requires every chunk but the last to be a multiple of this.
const CHUNK_GRANULARITY: u64 = 256 * 1024;

/// Consecutive failures without progress before an upload gives up.
const UPLOAD_MAX_RETRIES: u32 = 5;

/// Timeout of each storage request; a 16 MiB chunk on a slow uplink needs minutes.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);

/// Size of the pieces a file range is streamed in.
const STREAM_PIECE: usize = 256 * 1024;

/// Upload progress callback: bytes acknowledged and the total (`None` until a stream ends).
pub type ProgressFn = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;

pub(crate) fn round_chunk_size(size: u64) -> u64 {
    if size == 0 {
        return DEFAULT_CHUNK_SIZE;
    }
    size.div_ceil(CHUNK_GRANULARITY) * CHUNK_GRANULARITY
}

enum SourceKind {
    Path(PathBuf),
    Bytes(Vec<u8>),
    Reader {
        reader: Box<dyn AsyncRead + Send + Unpin>,
        size: Option<u64>,
    },
}

/// Something to upload: a file path, bytes in memory, or a stream.
///
/// Paths and bytes are read range by range and can be retried; a stream (any [`AsyncRead`]) is
/// read once with at most one chunk buffered, so pass its length when you know it.
///
/// # Examples
///
/// ```
/// use framequery::UploadSource;
///
/// let from_path = UploadSource::path("interview.mp4");
/// let from_bytes = UploadSource::bytes(vec![0_u8; 1024]);
/// let from_stream = UploadSource::reader(tokio::io::empty(), Some(0));
/// ```
pub struct UploadSource {
    kind: SourceKind,
}

impl fmt::Debug for UploadSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.kind {
            SourceKind::Path(p) => f.debug_tuple("UploadSource::Path").field(p).finish(),
            SourceKind::Bytes(b) => write!(f, "UploadSource::Bytes({} bytes)", b.len()),
            SourceKind::Reader { size, .. } => f
                .debug_struct("UploadSource::Reader")
                .field("size", size)
                .finish(),
        }
    }
}

impl UploadSource {
    /// Uploads the file at `path` (read range by range; retried on failure).
    #[must_use]
    pub fn path(path: impl Into<PathBuf>) -> Self {
        Self {
            kind: SourceKind::Path(path.into()),
        }
    }

    /// Uploads bytes already in memory.
    #[must_use]
    pub fn bytes(bytes: impl Into<Vec<u8>>) -> Self {
        Self {
            kind: SourceKind::Bytes(bytes.into()),
        }
    }

    /// Uploads a stream of `size` bytes (`None` when unknown).
    ///
    /// A stream cannot be re-read, so a single `PUT` of it is not retried; above the resumable
    /// threshold (or with an unknown size) a resumable session resends from its buffer.
    #[must_use]
    pub fn reader(reader: impl AsyncRead + Send + Unpin + 'static, size: Option<u64>) -> Self {
        Self {
            kind: SourceKind::Reader {
                reader: Box::new(reader),
                size,
            },
        }
    }

    /// The base name of a path, else `upload.bin`.
    pub(crate) fn default_file_name(&self) -> String {
        match &self.kind {
            SourceKind::Path(p) => p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| "upload.bin".to_owned()),
            _ => "upload.bin".to_owned(),
        }
    }

    /// Opens the source, measuring its size when possible.
    pub(crate) async fn open(self, size_hint: Option<u64>) -> Result<Opened> {
        Ok(match self.kind {
            SourceKind::Path(path) => {
                let meta = tokio::fs::metadata(&path).await.map_err(|e| {
                    UploadError::new(format!("cannot read {}: {e}", path.display()), None, 0)
                        .with_source(Box::new(e))
                })?;
                Opened {
                    size: Some(meta.len()),
                    data: Data::File(path),
                }
            }
            SourceKind::Bytes(bytes) => Opened {
                size: Some(bytes.len() as u64),
                data: Data::Bytes(Arc::new(bytes)),
            },
            SourceKind::Reader { reader, size } => Opened {
                size: size.or(size_hint),
                data: Data::Stream(Some(reader)),
            },
        })
    }
}

impl From<PathBuf> for UploadSource {
    fn from(path: PathBuf) -> Self {
        Self::path(path)
    }
}

impl From<&Path> for UploadSource {
    fn from(path: &Path) -> Self {
        Self::path(path)
    }
}

impl From<&str> for UploadSource {
    /// A file path.
    fn from(path: &str) -> Self {
        Self::path(path)
    }
}

impl From<String> for UploadSource {
    /// A file path.
    fn from(path: String) -> Self {
        Self::path(path)
    }
}

impl From<Vec<u8>> for UploadSource {
    fn from(bytes: Vec<u8>) -> Self {
        Self::bytes(bytes)
    }
}

impl From<&[u8]> for UploadSource {
    fn from(bytes: &[u8]) -> Self {
        Self::bytes(bytes)
    }
}

enum Data {
    File(PathBuf),
    Bytes(Arc<Vec<u8>>),
    Stream(Option<Box<dyn AsyncRead + Send + Unpin>>),
}

/// An opened source.
pub(crate) struct Opened {
    size: Option<u64>,
    data: Data,
}

impl fmt::Debug for Opened {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Opened")
            .field("size", &self.size)
            .field("seekable", &self.seekable())
            .finish_non_exhaustive()
    }
}

impl Opened {
    pub(crate) fn size(&self) -> Option<u64> {
        self.size
    }

    pub(crate) fn seekable(&self) -> bool {
        !matches!(self.data, Data::Stream(_))
    }

    /// The body for bytes `[start, end)` of a seekable source.
    async fn range_body(&mut self, start: u64, end: u64) -> io::Result<Body> {
        if end <= start {
            return Ok(Body::Empty);
        }
        match &self.data {
            Data::Bytes(bytes) => Ok(Body::Bytes(bytes[start as usize..end as usize].to_vec())),
            Data::File(path) => {
                let mut file = tokio::fs::File::open(path).await?;
                file.seek(SeekFrom::Start(start)).await?;
                Ok(Body::Stream(file_range_stream(file, end - start)))
            }
            Data::Stream(_) => Err(io::Error::other("a stream has no ranges")),
        }
    }

    /// The whole stream as one body (single `PUT`); counts the bytes sent.
    fn stream_body(&mut self, counter: Arc<AtomicU64>) -> io::Result<Body> {
        let Data::Stream(reader) = &mut self.data else {
            return Err(io::Error::other("not a stream"));
        };
        let reader = reader
            .take()
            .ok_or_else(|| io::Error::other("the stream was already consumed"))?;
        let stream = futures_util::stream::unfold(
            (reader, counter, false),
            |(mut r, counter, done)| async move {
                if done {
                    return None;
                }
                let mut buf = vec![0_u8; STREAM_PIECE];
                match r.read(&mut buf).await {
                    Ok(0) => None,
                    Ok(n) => {
                        buf.truncate(n);
                        counter.fetch_add(n as u64, Ordering::Relaxed);
                        Some((Ok(buf), (r, counter, false)))
                    }
                    Err(e) => Some((Err(e), (r, counter, true))),
                }
            },
        );
        Ok(Body::Stream(Box::pin(stream)))
    }

    /// Reads up to `n` bytes from a stream (fewer only at the end).
    async fn read_up_to(&mut self, n: usize) -> io::Result<Vec<u8>> {
        let Data::Stream(Some(reader)) = &mut self.data else {
            return Err(io::Error::other("not a readable stream"));
        };
        let mut out = vec![0_u8; n];
        let mut filled = 0;
        while filled < n {
            let read = reader.read(&mut out[filled..]).await?;
            if read == 0 {
                break;
            }
            filled += read;
        }
        out.truncate(filled);
        Ok(out)
    }
}

fn file_range_stream(file: tokio::fs::File, len: u64) -> BodyStream {
    let stream =
        futures_util::stream::unfold((file, len, false), |(mut file, left, done)| async move {
            if done || left == 0 {
                return None;
            }
            let mut buf =
                vec![0_u8; STREAM_PIECE.min(usize::try_from(left).unwrap_or(STREAM_PIECE))];
            match file.read(&mut buf).await {
                Ok(0) => Some((
                    Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "the file is shorter than its size",
                    )),
                    (file, left, true),
                )),
                Ok(n) => {
                    buf.truncate(n);
                    Some((Ok(buf), (file, left - n as u64, false)))
                }
                Err(e) => Some((Err(e), (file, left, true))),
            }
        });
    Box::pin(stream)
}

// ------------------------------------------------------------------------------------------------
// One storage request

enum Outcome {
    Response {
        status: u16,
        headers: HeaderMap,
        sent: u64,
    },
    Failed(TransportError),
}

impl Outcome {
    fn status(&self) -> Option<u16> {
        match self {
            Self::Response { status, .. } => Some(*status),
            Self::Failed(_) => None,
        }
    }

    fn ok(&self) -> bool {
        matches!(self.status(), Some(200 | 201))
    }

    /// 412: the signed `x-goog-if-generation-match: 0` precondition failed, so the object is
    /// already stored (a retried or replayed upload of a single-use URL). The upload is complete.
    fn exists(&self) -> bool {
        self.status() == Some(412)
    }

    fn is_308(&self) -> bool {
        self.status() == Some(308)
    }

    fn retryable(&self) -> bool {
        match self.status() {
            None => true,
            Some(s) => s == 408 || s == 429 || (500..=599).contains(&s),
        }
    }

    /// The next offset from a 308's `Range: bytes=0-<n>` (no header: nothing persisted).
    fn persisted(&self) -> u64 {
        let Self::Response { headers, .. } = self else {
            return 0;
        };
        header_str(headers, "range")
            .and_then(|r| r.trim().strip_prefix("bytes="))
            .and_then(|r| r.split_once('-'))
            .and_then(|(_, end)| end.trim().parse::<u64>().ok())
            .map_or(0, |end| end + 1)
    }

    fn header(&self, name: &str) -> Option<String> {
        match self {
            Self::Response { headers, .. } => header_str(headers, name).map(str::to_owned),
            Self::Failed(_) => None,
        }
    }

    fn into_error(self, offset: u64, what: &str) -> UploadError {
        match self {
            Self::Failed(err) => UploadError::new(format!("{what} failed: {err}"), None, offset)
                .with_source(err.source),
            Self::Response { status, .. } => UploadError::new(
                format!("{what} failed with HTTP {status} at byte {offset}"),
                Some(status),
                offset,
            ),
        }
    }
}

fn read_error(err: &io::Error, offset: u64) -> UploadError {
    UploadError::new(
        format!("reading the upload source failed: {err}"),
        None,
        offset,
    )
}

impl Client {
    async fn storage_send(
        &self,
        method: &'static str,
        url: &str,
        mut headers: Vec<(String, String)>,
        length: Option<u64>,
        body: Body,
    ) -> Outcome {
        headers.push(("user-agent".into(), user_agent()));
        if let Some(length) = length {
            headers.push(("content-length".into(), length.to_string()));
        }
        let request = Request {
            method,
            url: url.to_owned(),
            headers,
            body,
            timeout: UPLOAD_TIMEOUT,
        };
        let outcome = match self.inner.upload_transport.send(request).await {
            Ok(response) => Outcome::Response {
                status: response.status,
                headers: response.headers,
                sent: 0,
            },
            Err(err) => Outcome::Failed(err),
        };
        // The query string of a signed URL is a credential: never log it.
        let path = url.split('?').next().unwrap_or_default();
        tracing::event!(
            name: "framequery.upload.request",
            tracing::Level::DEBUG,
            http.request.method = method,
            url.path = path,
            http.response.status_code = outcome.status(),
            "upload {{http.request.method}} {{url.path}} -> {{http.response.status_code}}"
        );
        outcome
    }

    /// Uploads `src` to the signed targets.
    #[expect(
        clippy::too_many_arguments,
        reason = "internal: mirrors the upload plan's inputs"
    )]
    pub(crate) async fn upload(
        &self,
        put_url: &str,
        resumable_url: Option<&str>,
        headers: &HashMap<String, String>,
        src: &mut Opened,
        chunk_size: u64,
        threshold: u64,
        progress: Option<&ProgressFn>,
    ) -> Result<()> {
        let small = src.size.is_some_and(|s| s <= threshold);
        match resumable_url {
            Some(url) if !small && !url.is_empty() => {
                self.upload_resumable(url, headers, src, chunk_size, progress)
                    .await
            }
            _ => self.upload_single(put_url, headers, src, progress).await,
        }
    }

    /// One `PUT` with the signed headers, retried from byte 0 when the source is seekable.
    pub(crate) async fn upload_single(
        &self,
        url: &str,
        headers: &HashMap<String, String>,
        src: &mut Opened,
        progress: Option<&ProgressFn>,
    ) -> Result<()> {
        let signed: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut failures = 0;
        loop {
            let counter = Arc::new(AtomicU64::new(0));
            let body = if src.seekable() {
                src.range_body(0, src.size.unwrap_or_default())
                    .await
                    .map_err(|e| read_error(&e, 0))?
            } else {
                src.stream_body(Arc::clone(&counter))
                    .map_err(|e| read_error(&e, 0))?
            };
            let mut outcome = self
                .storage_send("PUT", url, signed.clone(), src.size, body)
                .await;
            if let Outcome::Response { sent, .. } = &mut outcome {
                *sent = counter.load(Ordering::Relaxed);
            }
            if outcome.ok() || outcome.exists() {
                let sent = match (&outcome, src.size) {
                    (_, Some(size)) => size,
                    (Outcome::Response { sent, .. }, None) => *sent,
                    (Outcome::Failed(_), None) => 0,
                };
                report(progress, sent, Some(sent));
                return Ok(());
            }
            if src.seekable() && outcome.retryable() && failures < UPLOAD_MAX_RETRIES {
                failures += 1;
                self.inner.clock.sleep(self.backoff(failures)).await;
                continue;
            }
            return Err(outcome.into_error(0, "Upload").into());
        }
    }

    #[expect(
        clippy::too_many_lines,
        reason = "one state machine, kept in one place like the reference"
    )]
    async fn upload_resumable(
        &self,
        url: &str,
        headers: &HashMap<String, String>,
        src: &mut Opened,
        chunk_size: u64,
        progress: Option<&ProgressFn>,
    ) -> Result<()> {
        // 1. Open the session.
        let mut start: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        start.push(("x-goog-resumable".into(), "start".into()));
        let mut failures = 0;
        let session = loop {
            let outcome = self
                .storage_send("POST", url, start.clone(), Some(0), Body::Empty)
                .await;
            if outcome.exists() {
                if let Some(size) = src.size {
                    report(progress, size, Some(size));
                }
                return Ok(());
            }
            if outcome.ok() {
                match outcome.header("location") {
                    Some(location) if !location.is_empty() => break location,
                    _ => {
                        return Err(UploadError::new(
                            "the resumable session start returned no Location header",
                            outcome.status(),
                            0,
                        )
                        .into())
                    }
                }
            }
            if outcome.retryable() && failures < UPLOAD_MAX_RETRIES {
                failures += 1;
                self.inner.clock.sleep(self.backoff(failures)).await;
                continue;
            }
            return Err(outcome.into_error(0, "Resumable session start").into());
        };

        // 2. Send chunks.
        let mut total = src.size; // None while a stream's length is unknown
        let mut offset: u64 = 0;
        let mut acknowledged: u64 = 0;
        let mut failures = 0;
        let mut buf: Vec<u8> = Vec::new();
        let mut buf_start: u64 = 0;
        let mut eof = false;
        let known = |total: Option<u64>| total.map_or_else(|| "*".to_owned(), |t| t.to_string());

        loop {
            let (body, end) = if src.seekable() {
                let total = total.unwrap_or_default();
                let end = (offset + chunk_size).min(total);
                (
                    src.range_body(offset, end)
                        .await
                        .map_err(|e| read_error(&e, offset))?,
                    end,
                )
            } else {
                if offset < buf_start {
                    return Err(UploadError::new(
                        "storage asked to resend bytes a non-seekable stream no longer holds",
                        None,
                        offset,
                    )
                    .into());
                }
                buf.drain(
                    ..usize::try_from(offset - buf_start)
                        .unwrap_or(usize::MAX)
                        .min(buf.len()),
                );
                buf_start = offset;
                // Hold one chunk plus one byte, so we know whether this chunk is the last one.
                let want = usize::try_from(chunk_size + 1).unwrap_or(usize::MAX);
                while buf.len() < want && !eof {
                    let piece = src
                        .read_up_to(want - buf.len())
                        .await
                        .map_err(|e| read_error(&e, offset))?;
                    if piece.is_empty() {
                        eof = true;
                    } else {
                        buf.extend_from_slice(&piece);
                    }
                }
                if eof {
                    let length = buf_start + buf.len() as u64;
                    if total.is_some_and(|t| t != length) {
                        return Err(UploadError::new(
                            format!(
                                "the stream ended after {length} bytes; its size was given as {}",
                                known(total)
                            ),
                            None,
                            offset,
                        )
                        .into());
                    }
                    total = Some(length);
                }
                let n = buf
                    .len()
                    .min(usize::try_from(chunk_size).unwrap_or(usize::MAX));
                let body = if n == 0 {
                    Body::Empty
                } else {
                    Body::Bytes(buf[..n].to_vec())
                };
                (body, offset + n as u64)
            };

            let range = if end > offset {
                format!("bytes {offset}-{}/{}", end - 1, known(total))
            } else {
                format!("bytes */{}", known(total))
            };
            let mut outcome = self
                .storage_send(
                    "PUT",
                    &session,
                    vec![("content-range".into(), range)],
                    Some(end - offset),
                    body,
                )
                .await;

            if outcome.is_308() {
                offset = outcome.persisted();
                if offset > acknowledged {
                    acknowledged = offset;
                    failures = 0;
                    report(progress, offset, total);
                }
                continue;
            }

            if !outcome.ok() && outcome.retryable() {
                // Back off, then ask storage how much it has (DESIGN.md 9, step 4).
                loop {
                    failures += 1;
                    if failures > UPLOAD_MAX_RETRIES {
                        return Err(outcome.into_error(offset, "Upload").into());
                    }
                    self.inner.clock.sleep(self.backoff(failures)).await;
                    let query = vec![("content-range".into(), format!("bytes */{}", known(total)))];
                    outcome = self
                        .storage_send("PUT", &session, query, Some(0), Body::Empty)
                        .await;
                    if outcome.ok() || outcome.exists() || outcome.is_308() {
                        break;
                    }
                    if !outcome.retryable() {
                        return Err(outcome.into_error(offset, "Upload status query").into());
                    }
                }
                if outcome.is_308() {
                    offset = outcome.persisted();
                    if offset > acknowledged {
                        acknowledged = offset;
                        failures = 0;
                        report(progress, offset, total);
                    }
                    continue;
                }
            }

            if outcome.ok() || outcome.exists() {
                // Finished by a status query before we saw the end of a stream.
                let total = total.unwrap_or_else(|| acknowledged.max(end));
                if total > acknowledged || total == 0 {
                    report(progress, total, Some(total));
                }
                return Ok(());
            }

            return Err(outcome.into_error(offset, "Upload").into());
        }
    }
}

fn report(progress: Option<&ProgressFn>, sent: u64, total: Option<u64>) {
    if let Some(progress) = progress {
        progress(sent, total);
    }
}

// Rust guideline compliant 2026-02-16
