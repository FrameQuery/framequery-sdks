//! Response models and request parameter types.
//!
//! Field names are the wire names in `snake_case` (`jobId` becomes `job_id`). Every response model
//! keeps the fields this SDK version does not know in `extra`, and is parsed leniently: a field of
//! an unexpected type is treated as absent. Models implement [`serde::Deserialize`] from, and
//! [`serde::Serialize`] to, the wire format.

use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use crate::json::Obj;

macro_rules! deserialize_via {
    ($ty:ty, $parse:expr) => {
        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = Value::deserialize(deserializer)?;
                if !value.is_object() {
                    return Err(serde::de::Error::custom(concat!(
                        stringify!($ty),
                        " must be a JSON object"
                    )));
                }
                Ok($parse(Obj::new(value)))
            }
        }
    };
}

// ------------------------------------------------------------------------------------------------
// Jobs

/// The derived job state. Branch on it, not on the legacy [`Job::status`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum JobState {
    /// A URL job waiting for its fetch.
    Queued,
    /// Waiting for the file to be uploaded to the signed URL (expires after one hour).
    AwaitingUpload,
    /// Running.
    Processing,
    /// Terminal: every requested stage finished.
    Completed,
    /// Terminal: a stage failed (completed stages stay readable).
    Failed,
    /// Terminal: the job was cancelled.
    Cancelled,
    /// Terminal: the job expired before it completed.
    Expired,
    /// A state this SDK version does not know (or `""` when absent), kept verbatim.
    Unknown(String),
}

impl Default for JobState {
    /// An absent state: `Unknown("")`.
    fn default() -> Self {
        Self::Unknown(String::new())
    }
}

impl JobState {
    /// Parses a wire value; the pre-rename `uploading` becomes [`JobState::AwaitingUpload`].
    #[must_use]
    pub fn parse(state: &str) -> Self {
        match state {
            "queued" => Self::Queued,
            "awaiting_upload" | "uploading" => Self::AwaitingUpload,
            "processing" => Self::Processing,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            "expired" => Self::Expired,
            other => Self::Unknown(other.to_owned()),
        }
    }

    /// Returns the wire value (`""` for an absent state).
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Queued => "queued",
            Self::AwaitingUpload => "awaiting_upload",
            Self::Processing => "processing",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
            Self::Unknown(s) => s,
        }
    }

    /// Returns whether the state is completed, failed, cancelled or expired.
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Expired
        )
    }

    /// Returns whether this SDK version knows the state.
    #[must_use]
    pub fn is_known(&self) -> bool {
        !matches!(self, Self::Unknown(_))
    }
}

impl fmt::Display for JobState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl Serialize for JobState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

/// A job or stage failure (data on the job, not a Rust error).
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct JobError {
    /// `VISION_FAILED`, `FETCH_FAILED`, `EXPIRED`, `CANCELLED`, ...
    pub code: String,
    /// Fixed catalog text for the code.
    pub message: String,
    /// The failing stage, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl JobError {
    fn parse(mut o: Obj) -> Self {
        Self {
            code: o.string("code"),
            message: o.string("message"),
            stage: o.opt_string("stage"),
            extra: o.into_extra(),
        }
    }
}

/// One pipeline stage.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Stage {
    /// `pending`, `running`, `completed`, `failed`, `skipped`, or `""` when not reported.
    pub status: String,
    /// RFC 3339 start time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// RFC 3339 completion time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// The stage failure, if it failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JobError>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Stage {
    fn parse(mut o: Obj) -> Self {
        Self {
            status: o.string("status"),
            started_at: o.opt_string("startedAt"),
            completed_at: o.opt_string("completedAt"),
            error: o.obj("error").map(JobError::parse),
            extra: o.into_extra(),
        }
    }
}

/// Per-stage status. A missing stage has status `""`, never `None`.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[non_exhaustive]
pub struct Stages {
    /// Ingest (download / probe).
    pub ingest: Stage,
    /// Scene detection and captions.
    pub vision: Stage,
    /// Speech to text.
    pub transcript: Stage,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Stages {
    fn parse(mut o: Obj) -> Self {
        Self {
            ingest: Stage::parse(o.obj_or_empty("ingest")),
            vision: Stage::parse(o.obj_or_empty("vision")),
            transcript: Stage::parse(o.obj_or_empty("transcript")),
            extra: o.into_extra(),
        }
    }
}

/// The detected format. `tier` is `standard` or `raw` (camera RAW pricing).
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct JobFormat {
    /// `standard` or `raw`.
    pub tier: String,
    /// Container names reported by the probe.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// File extension.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl JobFormat {
    fn parse(mut o: Obj) -> Self {
        Self {
            tier: o.string("tier"),
            container: o.opt_string("container"),
            extension: o.opt_string("extension"),
            extra: o.into_extra(),
        }
    }
}

/// Billing amounts in US cents. Only completed stages are charged.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Billing {
    /// `standard` or `raw`.
    pub tier: String,
    /// Always `USD`.
    pub currency: String,
    /// Billable footage seconds (30 s minimum), once the duration is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billable_seconds: Option<i64>,
    /// The current hold for the job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_cents: Option<i64>,
    /// Charged so far (completed stages only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub charged_cents: Option<i64>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Billing {
    fn parse(mut o: Obj) -> Self {
        Self {
            tier: o.string("tier"),
            currency: o.string("currency"),
            billable_seconds: o.opt_i64("billableSeconds"),
            estimated_cents: o.opt_i64("estimatedCents"),
            charged_cents: o.opt_i64("chargedCents"),
            extra: o.into_extra(),
        }
    }
}

/// The signed upload URL of one extra audio track.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AudioTrackUploadUrl {
    /// The track index in the create request.
    pub index: i64,
    /// Signed PUT URL.
    pub upload_url: String,
}

/// Signed Google Cloud Storage targets returned by `POST /jobs` (valid for one hour).
///
/// Every header in `headers` is part of the signature and must be sent verbatim.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct UploadTarget {
    /// Signed PUT URL.
    #[serde(rename = "uploadUrl")]
    pub url: String,
    /// Always `PUT`.
    #[serde(rename = "uploadMethod")]
    pub method: String,
    /// The signed headers to send verbatim.
    #[serde(rename = "uploadHeaders")]
    pub headers: HashMap<String, String>,
    /// Signed POST URL that opens a resumable session.
    #[serde(rename = "resumableUploadUrl", skip_serializing_if = "Option::is_none")]
    pub resumable_url: Option<String>,
    /// Lifetime of the URLs.
    pub expires_in_seconds: i64,
    /// The size limit of the file's format tier.
    pub max_upload_bytes: i64,
    /// Signed URL of a single separate audio file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_upload_url: Option<String>,
    /// Signed URLs of the extra audio tracks.
    pub audio_track_upload_urls: Vec<AudioTrackUploadUrl>,
    /// Signed headers for the audio uploads.
    pub audio_upload_headers: HashMap<String, String>,
}

impl UploadTarget {
    fn parse(o: &mut Obj) -> Self {
        Self {
            url: o.string("uploadUrl"),
            method: o
                .opt_string("uploadMethod")
                .unwrap_or_else(|| "PUT".to_owned()),
            headers: o.str_map("uploadHeaders"),
            resumable_url: o.opt_string("resumableUploadUrl"),
            expires_in_seconds: o.i64("expiresInSeconds"),
            max_upload_bytes: o.i64("maxUploadBytes"),
            audio_upload_url: o.opt_string("audioUploadUrl"),
            audio_track_upload_urls: o
                .obj_list("audioTrackUploadUrls")
                .into_iter()
                .map(|mut u| AudioTrackUploadUrl {
                    index: u.i64("index"),
                    upload_url: u.string("uploadUrl"),
                })
                .collect(),
            audio_upload_headers: o.str_map("audioUploadHeaders"),
        }
    }
}

/// A processing job. Branch on [`Job::state`]; `status` is the legacy pipeline string.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Job {
    /// The job id (a UUID).
    pub job_id: String,
    /// The derived state.
    pub state: JobState,
    /// The legacy pipeline status (informational).
    pub status: String,
    /// `all`, `transcript` or `vision`.
    pub processing_mode: String,
    /// The detected format.
    pub format: JobFormat,
    /// Per-stage status.
    pub stages: Stages,
    /// The job failure, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JobError>,
    /// Your metadata, echoed verbatim.
    pub metadata: HashMap<String, String>,
    /// `self`, `transcript`, `scenes`, `cancel`, each only when applicable.
    pub links: HashMap<String, String>,
    /// The uploaded or fetched file name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_filename: Option<String>,
    /// `api`, `url` or `batch`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Media duration in seconds, once probed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
    /// The batch this job belongs to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    /// RFC 3339 creation time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// RFC 3339 update time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// RFC 3339 completion time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// Billing, once known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing: Option<Billing>,
    /// Seconds until the job is expected to complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_completion_time_seconds: Option<i64>,
    /// Number of extra audio tracks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_track_count: Option<i64>,
    /// Number of extra audio tracks already transcribed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_tracks_completed: Option<i64>,
    /// Labels of the extra audio tracks.
    pub audio_track_names: Vec<String>,
    /// Number of clips of a continuous batch job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_count: Option<i64>,
    /// Whether the job joins continuous clips.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuous_shoot: Option<bool>,
    /// Signed upload targets (create responses only).
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub upload: Option<UploadTarget>,
    /// The request id of the response that carried this job.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know (`statusHistory`, `processedData`, ...).
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Job {
    /// Returns whether the job is completed, failed, cancelled or expired.
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        self.state.is_terminal()
    }

    /// Returns whether the job is completed.
    #[must_use]
    pub fn is_complete(&self) -> bool {
        self.state == JobState::Completed
    }

    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        let state = o
            .opt_string("state")
            .map(|s| JobState::parse(&s))
            .unwrap_or_default();
        let upload = o
            .contains("uploadUrl")
            .then(|| UploadTarget::parse(&mut o))
            .filter(|u| !u.url.is_empty());
        Self {
            job_id: o.string("jobId"),
            state,
            status: o.string("status"),
            processing_mode: o.string("processingMode"),
            format: JobFormat::parse(o.obj_or_empty("format")),
            stages: Stages::parse(o.obj_or_empty("stages")),
            error: o.obj("error").map(JobError::parse),
            metadata: o.str_map("metadata"),
            links: o.str_map("links"),
            original_filename: o.opt_string("originalFilename"),
            source: o.opt_string("source"),
            duration_seconds: o.opt_f64("durationSeconds"),
            batch_id: o.opt_string("batchId"),
            created_at: o.opt_string("createdAt"),
            updated_at: o.opt_string("updatedAt"),
            completed_at: o.opt_string("completedAt"),
            billing: o.obj("billing").map(Billing::parse),
            estimated_completion_time_seconds: o.opt_i64("estimatedCompletionTimeSeconds"),
            audio_track_count: o.opt_i64("audioTrackCount"),
            audio_tracks_completed: o.opt_i64("audioTracksCompleted"),
            audio_track_names: o.str_list("audioTrackNames"),
            clip_count: o.opt_i64("clipCount"),
            continuous_shoot: o.opt_bool("continuousShoot"),
            upload,
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Job, |o| Job::parse(o, None));

/// One item of a batch: the job plus the clip `index`.
///
/// A clip whose job could not be created has `job_id == ""`, state `failed` and error code
/// `INTERNAL_ERROR`.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[non_exhaustive]
pub struct BatchJob {
    /// The clip index in the request.
    pub index: i64,
    /// The job.
    #[serde(flatten)]
    pub job: Job,
}

impl BatchJob {
    fn parse(mut o: Obj) -> Self {
        let index = o.i64("index");
        Self {
            index,
            job: Job::parse(o, None),
        }
    }
}

impl std::ops::Deref for BatchJob {
    type Target = Job;

    fn deref(&self) -> &Job {
        &self.job
    }
}

deserialize_via!(BatchJob, BatchJob::parse);

/// The result of `POST /jobs/batch`.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Batch {
    /// The batch id.
    pub batch_id: String,
    /// `independent` or `continuous`.
    pub mode: String,
    /// One item per clip (one job for a continuous batch).
    pub jobs: Vec<BatchJob>,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Batch {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        Self {
            batch_id: o.string("batchId"),
            mode: o.string("mode"),
            jobs: o
                .obj_list("jobs")
                .into_iter()
                .map(BatchJob::parse)
                .collect(),
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Batch, |o| Batch::parse(o, None));

// ------------------------------------------------------------------------------------------------
// Results

/// A detected scene. Times are seconds.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Scene {
    /// Position in the scene list.
    pub index: i64,
    /// Start, in seconds.
    pub start_time: f64,
    /// End, in seconds.
    pub end_time: f64,
    /// Caption of the scene.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Detected objects.
    pub objects: Vec<String>,
    /// Hex colours, e.g. `#1e3a8a`.
    pub color_palette: Vec<String>,
    /// Shot type, e.g. `medium`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shot_type: Option<String>,
    /// Shot angle, e.g. `eye-level`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shot_angle: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Scene {
    pub(crate) fn parse(mut o: Obj) -> Self {
        // startTime/endTime, falling back to the deprecated startTs/endTs.
        let start = o.opt_f64("startTime");
        let start_ts = o.opt_f64("startTs");
        let end = o.opt_f64("endTime");
        let end_ts = o.opt_f64("endTs");
        Self {
            index: o.i64("index"),
            start_time: start.or(start_ts).unwrap_or_default(),
            end_time: end.or(end_ts).unwrap_or_default(),
            description: o.opt_string("description"),
            objects: o.str_list("objects"),
            color_palette: o.str_list("colorPalette"),
            shot_type: o.opt_string("shotType"),
            shot_angle: o.opt_string("shotAngle"),
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Scene, Scene::parse);

/// One transcript segment. Times are seconds.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TranscriptSegment {
    /// Start, in seconds.
    pub start_time: f64,
    /// End, in seconds.
    pub end_time: f64,
    /// The text.
    pub text: String,
    /// An entry of the transcript's `speakers`, or `None` when unattributed.
    pub speaker: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl TranscriptSegment {
    fn parse(mut o: Obj) -> Self {
        let speaker = if o.contains("speaker") {
            o.opt_string("speaker")
        } else {
            o.opt_i64("speakerTag").map(|tag| format!("Speaker {tag}"))
        };
        o.opt_i64("speakerTag"); // deprecated; consumed so it does not land in `extra`
        Self {
            start_time: o.f64("startTime"),
            end_time: o.f64("endTime"),
            text: o.string("text"),
            speaker,
            extra: o.into_extra(),
        }
    }
}

fn segments_and_text(o: &mut Obj) -> (Vec<TranscriptSegment>, String) {
    let segments: Vec<TranscriptSegment> = o
        .obj_list("segments")
        .into_iter()
        .map(TranscriptSegment::parse)
        .collect();
    let text = o.opt_string("text").unwrap_or_else(|| {
        segments
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    });
    (segments, text)
}

/// One audio track of a multi-track job.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TranscriptTrack {
    /// The track index.
    pub track_index: i64,
    /// The track label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_name: Option<String>,
    /// Track status, e.g. `STT_COMPLETED`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Detected language.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Speaker labels.
    pub speakers: Vec<String>,
    /// The track's full text.
    pub text: String,
    /// The track's segments.
    pub segments: Vec<TranscriptSegment>,
    /// Failure code of a failed track.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl TranscriptTrack {
    fn parse(mut o: Obj) -> Self {
        let (segments, text) = segments_and_text(&mut o);
        Self {
            track_index: o.i64("trackIndex"),
            track_name: o.opt_string("trackName"),
            status: o.opt_string("status"),
            language: o.opt_string("language"),
            speakers: o.str_list("speakers"),
            text,
            segments,
            error_code: o.opt_string("errorCode"),
            extra: o.into_extra(),
        }
    }
}

/// `GET /jobs/{id}/transcript`. Multi-track jobs requested without a track fill `tracks`.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Transcript {
    /// The job id.
    pub job_id: String,
    /// Detected language.
    pub language: String,
    /// Every speaker label used by a segment.
    pub speakers: Vec<String>,
    /// The full transcript (segment texts joined by single spaces).
    pub text: String,
    /// The segments.
    pub segments: Vec<TranscriptSegment>,
    /// Per-track transcripts of a multi-track job.
    pub tracks: Vec<TranscriptTrack>,
    /// The selected track, when one was requested.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_index: Option<i64>,
    /// The selected track's label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_name: Option<String>,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Transcript {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        let (segments, text) = segments_and_text(&mut o);
        Self {
            job_id: o.string("jobId"),
            language: o.string("language"),
            speakers: o.str_list("speakers"),
            text,
            segments,
            tracks: o
                .obj_list("tracks")
                .into_iter()
                .map(TranscriptTrack::parse)
                .collect(),
            track_index: o.opt_i64("trackIndex"),
            track_name: o.opt_string("trackName"),
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Transcript, |o| Transcript::parse(o, None));

/// What `process()` returns. A stage that did not run gives `None`.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct ProcessResult {
    /// The completed job.
    pub job: Job,
    /// The transcript, unless the transcript stage did not run.
    pub transcript: Option<Transcript>,
    /// The scenes, unless the vision stage did not run.
    pub scenes: Option<Vec<Scene>>,
}

// ------------------------------------------------------------------------------------------------
// Account and discovery

/// The API credit position. `available` is false when credits could not be read.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ApiQuota {
    /// Whether the other fields could be read.
    pub available: bool,
    /// Credit balance in cents.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance_cents: Option<i64>,
    /// Reserved by in-flight jobs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub held_cents: Option<i64>,
    /// Balance minus holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_cents: Option<i64>,
    /// Whether the account is billed after use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pay_as_you_go: Option<bool>,
    /// Billable seconds this UTC month.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub month_usage_seconds: Option<i64>,
    /// `standard` or `volume`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    /// Monthly seconds after which volume rates apply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume_threshold_seconds: Option<i64>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `GET /quota`. Legacy desktop fields are in `extra`.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[non_exhaustive]
pub struct Quota {
    /// The API credit position.
    pub api: ApiQuota,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Quota {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        let mut a = o.obj_or_empty("api");
        let api = ApiQuota {
            available: a.bool("available"),
            balance_cents: a.opt_i64("balanceCents"),
            held_cents: a.opt_i64("heldCents"),
            available_cents: a.opt_i64("availableCents"),
            pay_as_you_go: a.opt_bool("payAsYouGo"),
            month_usage_seconds: a.opt_i64("monthUsageSeconds"),
            tier: a.opt_string("tier"),
            volume_threshold_seconds: a.opt_i64("volumeThresholdSeconds"),
            extra: a.into_extra(),
        };
        Self {
            api,
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Quota, |o| Quota::parse(o, None));

/// US cents per footage-hour, per stage.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PricingTier {
    /// Vision rate.
    pub vision_cents_per_hour: i64,
    /// Transcript rate per audio track.
    pub transcript_cents_per_hour: i64,
    /// Vision rate beyond the monthly volume threshold.
    pub volume_vision_cents_per_hour: i64,
    /// Transcript rate beyond the monthly volume threshold.
    pub volume_transcript_cents_per_hour: i64,
    /// Vision plus one transcript track.
    pub all_cents_per_hour: i64,
    /// Volume vision plus one volume transcript track.
    pub volume_all_cents_per_hour: i64,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl PricingTier {
    fn parse(mut o: Obj) -> Self {
        Self {
            vision_cents_per_hour: o.i64("visionCentsPerHour"),
            transcript_cents_per_hour: o.i64("transcriptCentsPerHour"),
            volume_vision_cents_per_hour: o.i64("volumeVisionCentsPerHour"),
            volume_transcript_cents_per_hour: o.i64("volumeTranscriptCentsPerHour"),
            all_cents_per_hour: o.i64("allCentsPerHour"),
            volume_all_cents_per_hour: o.i64("volumeAllCentsPerHour"),
            extra: o.into_extra(),
        }
    }
}

/// `GET /pricing`. `raw` is the camera-RAW price tier (unknown fields are in `extra`).
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Pricing {
    /// Always `USD`.
    pub currency: String,
    /// Always `footage_hour`.
    pub unit: String,
    /// Standard-format rates.
    pub standard: PricingTier,
    /// Camera-RAW rates.
    pub raw: PricingTier,
    /// Monthly seconds after which volume rates apply.
    pub volume_threshold_seconds: i64,
    /// Every job is billed at least this many seconds.
    pub min_billable_seconds: i64,
    /// How the total is rounded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rounding: Option<String>,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Pricing {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        Self {
            currency: o.string("currency"),
            unit: o.string("unit"),
            standard: PricingTier::parse(o.obj_or_empty("standard")),
            raw: PricingTier::parse(o.obj_or_empty("raw")),
            volume_threshold_seconds: o.i64("volumeThresholdSeconds"),
            min_billable_seconds: o.i64("minBillableSeconds"),
            rounding: o.opt_string("rounding"),
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Pricing, |o| Pricing::parse(o, None));

/// `GET /pricing/estimate`: the exact charge if every requested stage completes.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PriceEstimate {
    /// The charge in US cents.
    pub cents: i64,
    /// `cents / 100`.
    pub usd: f64,
    /// Always `USD`.
    pub currency: String,
    /// `ceil(duration)`, at least the minimum.
    pub billable_seconds: i64,
    /// Echo of the input duration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
    /// `standard` or `raw`.
    pub tier: String,
    /// The processing mode.
    pub mode: String,
    /// Transcribed audio tracks.
    pub audio_tracks: i64,
    /// Seconds already used this month.
    pub prior_usage_seconds: i64,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl PriceEstimate {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        Self {
            cents: o.i64("cents"),
            usd: o.f64("usd"),
            currency: o.string("currency"),
            billable_seconds: o.i64("billableSeconds"),
            duration_seconds: o.opt_f64("durationSeconds"),
            tier: o.string("tier"),
            mode: o.string("mode"),
            audio_tracks: o.i64("audioTracks"),
            prior_usage_seconds: o.i64("priorUsageSeconds"),
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(PriceEstimate, |o| PriceEstimate::parse(o, None));

/// Which camera RAW families are enabled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[non_exhaustive]
pub struct RawFormats {
    /// RED R3D.
    pub r3d: bool,
    /// Blackmagic RAW.
    pub braw: bool,
    /// ARRIRAW.
    pub arri: bool,
}

/// Upload and duration limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FormatLimits {
    /// Size limit of standard files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub standard_max_bytes: Option<i64>,
    /// Size limit of camera RAW files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_max_bytes: Option<i64>,
    /// Longest accepted media duration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_duration_sec: Option<i64>,
    /// Lifetime of signed upload URLs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_url_expiry_seconds: Option<i64>,
}

/// `GET /formats`: accepted formats and limits.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Formats {
    /// Advertised extensions (unknown extensions are also accepted).
    pub standard: Vec<String>,
    /// Audio-only extensions.
    pub audio_only: Vec<String>,
    /// Enabled camera RAW families.
    pub raw: RawFormats,
    /// Extension to RAW family.
    pub raw_extensions: HashMap<String, String>,
    /// Rejected extensions.
    pub blocked: Vec<String>,
    /// `accepted`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unknown_extensions: Option<String>,
    /// Size and duration limits.
    pub limits: FormatLimits,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Formats {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        let mut r = o.obj_or_empty("raw");
        let mut l = o.obj_or_empty("limits");
        Self {
            standard: o.str_list("standard"),
            audio_only: o.str_list("audioOnly"),
            raw: RawFormats {
                r3d: r.bool("r3d"),
                braw: r.bool("braw"),
                arri: r.bool("arri"),
            },
            raw_extensions: o.str_map("rawExtensions"),
            blocked: o.str_list("blocked"),
            unknown_extensions: o.opt_string("unknownExtensions"),
            limits: FormatLimits {
                standard_max_bytes: l.opt_i64("standardMaxBytes"),
                raw_max_bytes: l.opt_i64("rawMaxBytes"),
                max_duration_sec: l.opt_i64("maxDurationSec"),
                upload_url_expiry_seconds: l.opt_i64("uploadUrlExpirySeconds"),
            },
            request_id,
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(Formats, |o| Formats::parse(o, None));

// ------------------------------------------------------------------------------------------------
// Webhooks

/// A verified webhook delivery. `id` is the `webhook-id` header: dedupe on it.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[non_exhaustive]
pub struct WebhookEvent {
    /// The `webhook-id` header (stable across retries of one event).
    #[serde(skip)]
    pub id: String,
    /// `job.completed`, `job.failed`, `job.cancelled`, `webhook.test`; unknown types kept.
    pub r#type: String,
    /// RFC 3339 event time.
    pub timestamp: String,
    /// The job.
    pub data: Job,
    /// `self` link of the job.
    pub links: HashMap<String, String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl WebhookEvent {
    pub(crate) fn parse(mut o: Obj, id: String) -> Self {
        Self {
            id,
            r#type: o.string("type"),
            timestamp: o.string("timestamp"),
            data: Job::parse(o.obj_or_empty("data"), None),
            links: o.str_map("links"),
            extra: o.into_extra(),
        }
    }
}

/// One entry of the webhook delivery log.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct WebhookDelivery {
    /// `{jobId}:{eventType}`.
    pub id: String,
    /// The job id.
    pub job_id: String,
    /// The event type.
    pub event_type: String,
    /// The receiver host.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_host: Option<String>,
    /// `in_flight`, `pending_retry`, `delivered`, `failed`, `disabled`.
    pub status: String,
    /// Attempts made.
    pub attempts: i64,
    /// HTTP status of the last attempt (0 when there was no response).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_status: Option<i64>,
    /// Failure class and the start of your endpoint's response.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// True after a 410: no further deliveries for this job and event.
    pub disabled: bool,
    /// RFC 3339 delivery time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<String>,
    /// RFC 3339 creation time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl WebhookDelivery {
    pub(crate) fn parse(mut o: Obj) -> Self {
        Self {
            id: o.string("id"),
            job_id: o.string("jobId"),
            event_type: o.string("eventType"),
            url_host: o.opt_string("urlHost"),
            status: o.string("status"),
            attempts: o.i64("attempts"),
            last_status: o.opt_i64("lastStatus"),
            last_error: o.opt_string("lastError"),
            disabled: o.bool("disabled"),
            delivered_at: o.opt_string("deliveredAt"),
            created_at: o.opt_string("createdAt"),
            extra: o.into_extra(),
        }
    }
}

deserialize_via!(WebhookDelivery, WebhookDelivery::parse);

/// `POST /webhooks/test`. `status_code` is 0 when the receiver gave no response.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct WebhookTestResult {
    /// Whether the receiver answered 2xx.
    pub delivered: bool,
    /// The receiver's HTTP status.
    pub status_code: i64,
    /// Round-trip time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    /// Failure class, e.g. `http_5xx: 503`, `timeout`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The request id of the response.
    #[serde(skip)]
    pub request_id: Option<String>,
    /// Fields this SDK version does not know.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl WebhookTestResult {
    pub(crate) fn parse(mut o: Obj, request_id: Option<String>) -> Self {
        Self {
            delivered: o.bool("delivered"),
            status_code: o.i64("statusCode"),
            latency_ms: o.opt_i64("latencyMs"),
            error: o.opt_string("error"),
            request_id,
            extra: o.into_extra(),
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Parameters

/// The stages a job runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
#[non_exhaustive]
pub enum ProcessingMode {
    /// Vision and transcript (the default).
    #[default]
    All,
    /// Transcript only.
    Transcript,
    /// Vision only.
    Vision,
}

impl ProcessingMode {
    /// Returns the wire value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Transcript => "transcript",
            Self::Vision => "vision",
        }
    }
}

impl fmt::Display for ProcessingMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// How a batch's clips become jobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
#[non_exhaustive]
pub enum BatchMode {
    /// One job per clip (the default).
    #[default]
    Independent,
    /// The clips are joined into one job.
    Continuous,
}

impl BatchMode {
    /// Returns the wire value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Independent => "independent",
            Self::Continuous => "continuous",
        }
    }
}

/// A server-rendered transcript export format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Format {
    /// SubRip.
    Srt,
    /// WebVTT.
    Vtt,
    /// Plain text.
    Txt,
}

impl Format {
    /// Returns the wire value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Srt => "srt",
            Self::Vtt => "vtt",
            Self::Txt => "txt",
        }
    }
}

/// One clip of a batch.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BatchClip {
    pub(crate) source_url: String,
    pub(crate) file_name: Option<String>,
    pub(crate) download_token: Option<String>,
    pub(crate) provider: Option<String>,
    pub(crate) metadata: Option<HashMap<String, String>>,
}

impl BatchClip {
    /// Creates a clip fetched from `source_url`.
    #[must_use]
    pub fn new(source_url: impl Into<String>) -> Self {
        Self {
            source_url: source_url.into(),
            ..Self::default()
        }
    }

    /// Sets the file name (defaults to the URL's last segment).
    #[must_use]
    pub fn file_name(mut self, name: impl Into<String>) -> Self {
        self.file_name = Some(name.into());
        self
    }

    /// Sets a bearer token for the download (never stored by the server).
    #[must_use]
    pub fn download_token(mut self, token: impl Into<String>) -> Self {
        self.download_token = Some(token.into());
        self
    }

    /// Sets the provider (`gdrive` or `dropbox`).
    #[must_use]
    pub fn provider(mut self, provider: impl Into<String>) -> Self {
        self.provider = Some(provider.into());
        self
    }

    /// Sets per-clip metadata (independent mode), merged over the batch metadata.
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

    pub(crate) fn to_wire(&self) -> Value {
        let mut m = Map::new();
        m.insert("sourceUrl".into(), Value::String(self.source_url.clone()));
        put_opt(&mut m, "fileName", self.file_name.as_ref());
        put_opt(&mut m, "downloadToken", self.download_token.as_ref());
        put_opt(&mut m, "provider", self.provider.as_ref());
        if let Some(md) = &self.metadata {
            m.insert("metadata".into(), metadata_value(md));
        }
        Value::Object(m)
    }
}

pub(crate) fn put_opt(m: &mut Map<String, Value>, key: &str, value: Option<&String>) {
    if let Some(v) = value {
        m.insert(key.to_owned(), Value::String(v.clone()));
    }
}

pub(crate) fn metadata_value(metadata: &HashMap<String, String>) -> Value {
    Value::Object(
        metadata
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect(),
    )
}

// Rust guideline compliant 2026-02-16
