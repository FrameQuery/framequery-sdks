"""Response models (DESIGN.md section 5).

Every model is parsed from the wire JSON with :meth:`from_dict` and keeps that JSON unchanged:
``model.to_dict()`` returns it, so fields this SDK version does not know yet stay readable.
Field names are the wire names in snake_case (``jobId`` -> ``job_id``).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, ClassVar, Dict, List, Mapping, Optional, Union

__all__ = [
    "KNOWN_STATES",
    "TERMINAL_STATES",
    "ApiQuota",
    "AudioTrack",
    "AudioTrackUploadUrl",
    "Batch",
    "BatchClip",
    "BatchJob",
    "Billing",
    "FormatLimits",
    "Formats",
    "Job",
    "JobError",
    "JobFormat",
    "PriceEstimate",
    "Pricing",
    "PricingTier",
    "ProcessResult",
    "Quota",
    "RawFormats",
    "Scene",
    "Stage",
    "Stages",
    "Transcript",
    "TranscriptSegment",
    "TranscriptTrack",
    "UploadTarget",
    "WebhookDelivery",
    "WebhookEvent",
    "WebhookTestResult",
]

KNOWN_STATES = frozenset(
    {"queued", "awaiting_upload", "processing", "completed", "failed", "cancelled", "expired"}
)
TERMINAL_STATES = frozenset({"completed", "failed", "cancelled", "expired"})

_LEGACY_STATES = {"uploading": "awaiting_upload"}


# --------------------------------------------------------------------------------------
# Lenient field readers: a wrong type is treated as absent, never raised.


def _str(d: Mapping[str, Any], key: str, default: str = "") -> str:
    v = d.get(key)
    return v if isinstance(v, str) else default


def _opt_str(d: Mapping[str, Any], key: str) -> Optional[str]:
    v = d.get(key)
    return v if isinstance(v, str) else None


def _opt_int(d: Mapping[str, Any], key: str) -> Optional[int]:
    v = d.get(key)
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return None


def _int(d: Mapping[str, Any], key: str, default: int = 0) -> int:
    v = _opt_int(d, key)
    return default if v is None else v


def _opt_float(d: Mapping[str, Any], key: str) -> Optional[float]:
    v = d.get(key)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return float(v)


def _float(d: Mapping[str, Any], key: str, default: float = 0.0) -> float:
    v = _opt_float(d, key)
    return default if v is None else v


def _opt_bool(d: Mapping[str, Any], key: str) -> Optional[bool]:
    v = d.get(key)
    return v if isinstance(v, bool) else None


def _bool(d: Mapping[str, Any], key: str, default: bool = False) -> bool:
    v = _opt_bool(d, key)
    return default if v is None else v


def _dict(d: Mapping[str, Any], key: str) -> Dict[str, Any]:
    v = d.get(key)
    return v if isinstance(v, dict) else {}


def _opt_dict(d: Mapping[str, Any], key: str) -> Optional[Dict[str, Any]]:
    v = d.get(key)
    return v if isinstance(v, dict) else None


def _str_map(d: Mapping[str, Any], key: str) -> Dict[str, str]:
    return {k: v for k, v in _dict(d, key).items() if isinstance(k, str) and isinstance(v, str)}


def _str_list(d: Mapping[str, Any], key: str) -> List[str]:
    v = d.get(key)
    if not isinstance(v, list):
        return []
    return [x for x in v if isinstance(x, str)]


def _dict_list(d: Mapping[str, Any], key: str) -> List[Dict[str, Any]]:
    v = d.get(key)
    if not isinstance(v, list):
        return []
    return [x for x in v if isinstance(x, dict)]


class _Model:
    """Base of every response model: keeps the decoded wire JSON."""

    _raw: ClassVar[Dict[str, Any]] = {}

    def to_dict(self) -> Dict[str, Any]:
        """The decoded JSON object this model was parsed from, unchanged."""
        return self._raw

    def _keep(self, raw: Dict[str, Any]) -> None:
        self.__dict__["_raw"] = raw


# --------------------------------------------------------------------------------------
# Jobs


@dataclass
class JobError(_Model):
    """``job.error`` / ``stages.*.error``: a job or stage failure (data, not an exception)."""

    code: str
    message: str
    stage: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> JobError:
        m = cls(code=_str(d, "code"), message=_str(d, "message"), stage=_opt_str(d, "stage"))
        m._keep(d)
        return m


@dataclass
class Stage(_Model):
    """One pipeline stage. ``status`` is ``pending|running|completed|failed|skipped``, or
    ``""`` when the server did not report the stage."""

    status: str = ""
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    error: Optional[JobError] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> Stage:
        err = _opt_dict(d, "error")
        m = cls(
            status=_str(d, "status"),
            started_at=_opt_str(d, "startedAt"),
            completed_at=_opt_str(d, "completedAt"),
            error=JobError.from_dict(err) if err is not None else None,
        )
        m._keep(d)
        return m


@dataclass
class Stages(_Model):
    """Per-stage status. A missing stage is ``Stage(status="")``, never ``None``."""

    ingest: Stage = field(default_factory=Stage)
    vision: Stage = field(default_factory=Stage)
    transcript: Stage = field(default_factory=Stage)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> Stages:
        m = cls(
            ingest=Stage.from_dict(_dict(d, "ingest")),
            vision=Stage.from_dict(_dict(d, "vision")),
            transcript=Stage.from_dict(_dict(d, "transcript")),
        )
        m._keep(d)
        return m


@dataclass
class JobFormat(_Model):
    """Detected format. ``tier`` is ``standard`` or ``raw`` (camera RAW pricing)."""

    tier: str = ""
    container: Optional[str] = None
    extension: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> JobFormat:
        m = cls(
            tier=_str(d, "tier"),
            container=_opt_str(d, "container"),
            extension=_opt_str(d, "extension"),
        )
        m._keep(d)
        return m


@dataclass
class Billing(_Model):
    """Amounts in US cents. Only completed stages are charged."""

    tier: str
    currency: str
    billable_seconds: Optional[int] = None
    estimated_cents: Optional[int] = None
    charged_cents: Optional[int] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> Billing:
        m = cls(
            tier=_str(d, "tier"),
            currency=_str(d, "currency"),
            billable_seconds=_opt_int(d, "billableSeconds"),
            estimated_cents=_opt_int(d, "estimatedCents"),
            charged_cents=_opt_int(d, "chargedCents"),
        )
        m._keep(d)
        return m


@dataclass
class AudioTrackUploadUrl(_Model):
    index: int
    upload_url: str

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> AudioTrackUploadUrl:
        m = cls(index=_int(d, "index"), upload_url=_str(d, "uploadUrl"))
        m._keep(d)
        return m


@dataclass
class UploadTarget(_Model):
    """Signed Google Cloud Storage targets returned by ``POST /jobs`` (valid for 1 hour).

    Every header in ``headers`` is part of the signature and must be sent verbatim.
    """

    url: str
    method: str = "PUT"
    headers: Dict[str, str] = field(default_factory=dict)
    resumable_url: Optional[str] = None
    expires_in_seconds: int = 0
    max_upload_bytes: int = 0
    audio_upload_url: Optional[str] = None
    audio_track_upload_urls: List[AudioTrackUploadUrl] = field(default_factory=list)
    audio_upload_headers: Dict[str, str] = field(default_factory=dict)

    @classmethod
    def from_job_dict(cls, d: Dict[str, Any]) -> UploadTarget:
        m = cls(
            url=_str(d, "uploadUrl"),
            method=_str(d, "uploadMethod", "PUT"),
            headers=_str_map(d, "uploadHeaders"),
            resumable_url=_opt_str(d, "resumableUploadUrl"),
            expires_in_seconds=_int(d, "expiresInSeconds"),
            max_upload_bytes=_int(d, "maxUploadBytes"),
            audio_upload_url=_opt_str(d, "audioUploadUrl"),
            audio_track_upload_urls=[
                AudioTrackUploadUrl.from_dict(x) for x in _dict_list(d, "audioTrackUploadUrls")
            ],
            audio_upload_headers=_str_map(d, "audioUploadHeaders"),
        )
        m._keep(d)
        return m


def _normalise_state(d: Mapping[str, Any]) -> str:
    state = _str(d, "state")
    return _LEGACY_STATES.get(state, state)


@dataclass
class Job(_Model):
    """A processing job. Branch on ``state``; ``status`` is the legacy pipeline string.

    ``state`` is one of ``queued``, ``awaiting_upload``, ``processing``, ``completed``,
    ``failed``, ``cancelled``, ``expired`` (unknown future values are kept verbatim).
    """

    job_id: str
    state: str
    status: str = ""
    processing_mode: str = ""
    format: JobFormat = field(default_factory=JobFormat)
    stages: Stages = field(default_factory=Stages)
    error: Optional[JobError] = None
    metadata: Dict[str, str] = field(default_factory=dict)
    links: Dict[str, str] = field(default_factory=dict)
    original_filename: Optional[str] = None
    source: Optional[str] = None
    duration_seconds: Optional[float] = None
    batch_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    completed_at: Optional[str] = None
    billing: Optional[Billing] = None
    estimated_completion_time_seconds: Optional[int] = None
    audio_track_count: Optional[int] = None
    audio_tracks_completed: Optional[int] = None
    audio_track_names: List[str] = field(default_factory=list)
    clip_count: Optional[int] = None
    continuous_shoot: Optional[bool] = None
    upload: Optional[UploadTarget] = None
    request_id: Optional[str] = None

    @property
    def is_terminal(self) -> bool:
        """``state`` is ``completed``, ``failed``, ``cancelled`` or ``expired``."""
        return self.state in TERMINAL_STATES

    @property
    def is_complete(self) -> bool:
        """``state == "completed"``."""
        return self.state == "completed"

    @classmethod
    def _fields_from(cls, d: Dict[str, Any], request_id: Optional[str]) -> Dict[str, Any]:
        err = _opt_dict(d, "error")
        billing = _opt_dict(d, "billing")
        return {
            "job_id": _str(d, "jobId"),
            "state": _normalise_state(d),
            "status": _str(d, "status"),
            "processing_mode": _str(d, "processingMode"),
            "format": JobFormat.from_dict(_dict(d, "format")),
            "stages": Stages.from_dict(_dict(d, "stages")),
            "error": JobError.from_dict(err) if err is not None else None,
            "metadata": _str_map(d, "metadata"),
            "links": _str_map(d, "links"),
            "original_filename": _opt_str(d, "originalFilename"),
            "source": _opt_str(d, "source"),
            "duration_seconds": _opt_float(d, "durationSeconds"),
            "batch_id": _opt_str(d, "batchId"),
            "created_at": _opt_str(d, "createdAt"),
            "updated_at": _opt_str(d, "updatedAt"),
            "completed_at": _opt_str(d, "completedAt"),
            "billing": Billing.from_dict(billing) if billing is not None else None,
            "estimated_completion_time_seconds": _opt_int(d, "estimatedCompletionTimeSeconds"),
            "audio_track_count": _opt_int(d, "audioTrackCount"),
            "audio_tracks_completed": _opt_int(d, "audioTracksCompleted"),
            "audio_track_names": _str_list(d, "audioTrackNames"),
            "clip_count": _opt_int(d, "clipCount"),
            "continuous_shoot": _opt_bool(d, "continuousShoot"),
            "upload": UploadTarget.from_job_dict(d)
            if isinstance(d.get("uploadUrl"), str)
            else None,
            "request_id": request_id,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Job:
        m = cls(**cls._fields_from(d, request_id))
        m._keep(d)
        return m


@dataclass
class BatchJob(Job):
    """A ``POST /jobs/batch`` item: the Job plus the clip ``index``.

    A clip whose job could not be created has ``job_id == ""``, ``state == "failed"`` and
    ``error.code == "INTERNAL_ERROR"``.
    """

    index: int = 0

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> BatchJob:
        m = cls(**cls._fields_from(d, None), index=_int(d, "index"))
        m._keep(d)
        return m


@dataclass
class Batch(_Model):
    batch_id: str
    mode: str
    jobs: List[BatchJob] = field(default_factory=list)
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Batch:
        m = cls(
            batch_id=_str(d, "batchId"),
            mode=_str(d, "mode"),
            jobs=[BatchJob.from_dict(x) for x in _dict_list(d, "jobs")],
            request_id=request_id,
        )
        m._keep(d)
        return m


# --------------------------------------------------------------------------------------
# Results


@dataclass
class Scene(_Model):
    """A detected scene. Times are seconds."""

    index: int
    start_time: float
    end_time: float
    description: Optional[str] = None
    objects: List[str] = field(default_factory=list)
    color_palette: List[str] = field(default_factory=list)
    shot_type: Optional[str] = None
    shot_angle: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> Scene:
        start = _opt_float(d, "startTime")
        end = _opt_float(d, "endTime")
        m = cls(
            index=_int(d, "index"),
            start_time=start if start is not None else _float(d, "startTs"),
            end_time=end if end is not None else _float(d, "endTs"),
            description=_opt_str(d, "description"),
            objects=_str_list(d, "objects"),
            color_palette=_str_list(d, "colorPalette"),
            shot_type=_opt_str(d, "shotType"),
            shot_angle=_opt_str(d, "shotAngle"),
        )
        m._keep(d)
        return m


@dataclass
class TranscriptSegment(_Model):
    """One transcript segment. Times are seconds; ``speaker`` is an entry of ``speakers``
    or ``None`` when diarization did not attribute the segment."""

    start_time: float
    end_time: float
    text: str
    speaker: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> TranscriptSegment:
        if "speaker" in d:
            speaker = _opt_str(d, "speaker")
        else:
            tag = _opt_int(d, "speakerTag")
            speaker = f"Speaker {tag}" if tag is not None else None
        m = cls(
            start_time=_float(d, "startTime"),
            end_time=_float(d, "endTime"),
            text=_str(d, "text"),
            speaker=speaker,
        )
        m._keep(d)
        return m


def _segments_and_text(d: Dict[str, Any]) -> tuple[List[TranscriptSegment], str]:
    segments = [TranscriptSegment.from_dict(x) for x in _dict_list(d, "segments")]
    text = _opt_str(d, "text")
    if text is None:
        text = " ".join(s.text for s in segments)
    return segments, text


@dataclass
class TranscriptTrack(_Model):
    """One audio track of a multi-track job."""

    track_index: int
    track_name: Optional[str] = None
    status: Optional[str] = None
    language: Optional[str] = None
    speakers: List[str] = field(default_factory=list)
    text: str = ""
    segments: List[TranscriptSegment] = field(default_factory=list)
    error_code: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> TranscriptTrack:
        segments, text = _segments_and_text(d)
        m = cls(
            track_index=_int(d, "trackIndex"),
            track_name=_opt_str(d, "trackName"),
            status=_opt_str(d, "status"),
            language=_opt_str(d, "language"),
            speakers=_str_list(d, "speakers"),
            text=text,
            segments=segments,
            error_code=_opt_str(d, "errorCode"),
        )
        m._keep(d)
        return m


@dataclass
class Transcript(_Model):
    """``GET /jobs/{id}/transcript``. Multi-track jobs without ``track`` fill ``tracks``."""

    job_id: str
    language: str = ""
    speakers: List[str] = field(default_factory=list)
    text: str = ""
    segments: List[TranscriptSegment] = field(default_factory=list)
    tracks: List[TranscriptTrack] = field(default_factory=list)
    track_index: Optional[int] = None
    track_name: Optional[str] = None
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Transcript:
        segments, text = _segments_and_text(d)
        m = cls(
            job_id=_str(d, "jobId"),
            language=_str(d, "language"),
            speakers=_str_list(d, "speakers"),
            text=text,
            segments=segments,
            tracks=[TranscriptTrack.from_dict(x) for x in _dict_list(d, "tracks")],
            track_index=_opt_int(d, "trackIndex"),
            track_name=_opt_str(d, "trackName"),
            request_id=request_id,
        )
        m._keep(d)
        return m


@dataclass
class ProcessResult:
    """What ``process()`` returns. A stage that did not run gives ``None``."""

    job: Job
    transcript: Optional[Transcript] = None
    scenes: Optional[List[Scene]] = None


# --------------------------------------------------------------------------------------
# Account and discovery


@dataclass
class ApiQuota(_Model):
    """API credit position. ``available`` is ``False`` when credits could not be read."""

    available: bool
    balance_cents: Optional[int] = None
    held_cents: Optional[int] = None
    available_cents: Optional[int] = None
    pay_as_you_go: Optional[bool] = None
    month_usage_seconds: Optional[int] = None
    tier: Optional[str] = None
    volume_threshold_seconds: Optional[int] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> ApiQuota:
        m = cls(
            available=_bool(d, "available"),
            balance_cents=_opt_int(d, "balanceCents"),
            held_cents=_opt_int(d, "heldCents"),
            available_cents=_opt_int(d, "availableCents"),
            pay_as_you_go=_opt_bool(d, "payAsYouGo"),
            month_usage_seconds=_opt_int(d, "monthUsageSeconds"),
            tier=_opt_str(d, "tier"),
            volume_threshold_seconds=_opt_int(d, "volumeThresholdSeconds"),
        )
        m._keep(d)
        return m


@dataclass
class Quota(_Model):
    """``GET /quota``. Legacy desktop fields are available through ``to_dict()``."""

    api: ApiQuota
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Quota:
        m = cls(api=ApiQuota.from_dict(_dict(d, "api")), request_id=request_id)
        m._keep(d)
        return m


@dataclass
class PricingTier(_Model):
    """US cents per footage-hour, per stage."""

    vision_cents_per_hour: int
    transcript_cents_per_hour: int
    volume_vision_cents_per_hour: int
    volume_transcript_cents_per_hour: int
    all_cents_per_hour: int
    volume_all_cents_per_hour: int

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> PricingTier:
        m = cls(
            vision_cents_per_hour=_int(d, "visionCentsPerHour"),
            transcript_cents_per_hour=_int(d, "transcriptCentsPerHour"),
            volume_vision_cents_per_hour=_int(d, "volumeVisionCentsPerHour"),
            volume_transcript_cents_per_hour=_int(d, "volumeTranscriptCentsPerHour"),
            all_cents_per_hour=_int(d, "allCentsPerHour"),
            volume_all_cents_per_hour=_int(d, "volumeAllCentsPerHour"),
        )
        m._keep(d)
        return m


@dataclass
class Pricing(_Model):
    """``GET /pricing``. ``raw`` is the camera-RAW price tier (not the raw JSON)."""

    currency: str
    unit: str
    standard: PricingTier
    raw: PricingTier
    volume_threshold_seconds: int
    min_billable_seconds: int
    rounding: Optional[str] = None
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Pricing:
        m = cls(
            currency=_str(d, "currency"),
            unit=_str(d, "unit"),
            standard=PricingTier.from_dict(_dict(d, "standard")),
            raw=PricingTier.from_dict(_dict(d, "raw")),
            volume_threshold_seconds=_int(d, "volumeThresholdSeconds"),
            min_billable_seconds=_int(d, "minBillableSeconds"),
            rounding=_opt_str(d, "rounding"),
            request_id=request_id,
        )
        m._keep(d)
        return m


@dataclass
class PriceEstimate(_Model):
    """``GET /pricing/estimate``: the exact charge if every requested stage completes."""

    cents: int
    usd: float
    currency: str
    billable_seconds: int
    tier: str
    mode: str
    audio_tracks: int
    prior_usage_seconds: int
    duration_seconds: Optional[float] = None
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> PriceEstimate:
        m = cls(
            cents=_int(d, "cents"),
            usd=_float(d, "usd"),
            currency=_str(d, "currency"),
            billable_seconds=_int(d, "billableSeconds"),
            tier=_str(d, "tier"),
            mode=_str(d, "mode"),
            audio_tracks=_int(d, "audioTracks"),
            prior_usage_seconds=_int(d, "priorUsageSeconds"),
            duration_seconds=_opt_float(d, "durationSeconds"),
            request_id=request_id,
        )
        m._keep(d)
        return m


@dataclass
class RawFormats(_Model):
    """Which camera RAW families are enabled."""

    r3d: bool = False
    braw: bool = False
    arri: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> RawFormats:
        m = cls(r3d=_bool(d, "r3d"), braw=_bool(d, "braw"), arri=_bool(d, "arri"))
        m._keep(d)
        return m


@dataclass
class FormatLimits(_Model):
    standard_max_bytes: Optional[int] = None
    raw_max_bytes: Optional[int] = None
    max_duration_sec: Optional[int] = None
    upload_url_expiry_seconds: Optional[int] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> FormatLimits:
        m = cls(
            standard_max_bytes=_opt_int(d, "standardMaxBytes"),
            raw_max_bytes=_opt_int(d, "rawMaxBytes"),
            max_duration_sec=_opt_int(d, "maxDurationSec"),
            upload_url_expiry_seconds=_opt_int(d, "uploadUrlExpirySeconds"),
        )
        m._keep(d)
        return m


@dataclass
class Formats(_Model):
    """``GET /formats``: accepted formats and limits."""

    standard: List[str] = field(default_factory=list)
    audio_only: List[str] = field(default_factory=list)
    raw: RawFormats = field(default_factory=RawFormats)
    raw_extensions: Dict[str, str] = field(default_factory=dict)
    blocked: List[str] = field(default_factory=list)
    unknown_extensions: Optional[str] = None
    limits: FormatLimits = field(default_factory=FormatLimits)
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> Formats:
        m = cls(
            standard=_str_list(d, "standard"),
            audio_only=_str_list(d, "audioOnly"),
            raw=RawFormats.from_dict(_dict(d, "raw")),
            raw_extensions=_str_map(d, "rawExtensions"),
            blocked=_str_list(d, "blocked"),
            unknown_extensions=_opt_str(d, "unknownExtensions"),
            limits=FormatLimits.from_dict(_dict(d, "limits")),
            request_id=request_id,
        )
        m._keep(d)
        return m


# --------------------------------------------------------------------------------------
# Webhooks


@dataclass
class WebhookEvent(_Model):
    """A verified webhook. ``id`` is the ``webhook-id`` header: dedupe on it."""

    id: str
    type: str
    timestamp: str
    data: Job
    links: Dict[str, str] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: Dict[str, Any], event_id: str) -> WebhookEvent:
        m = cls(
            id=event_id,
            type=_str(d, "type"),
            timestamp=_str(d, "timestamp"),
            data=Job.from_dict(_dict(d, "data")),
            links=_str_map(d, "links"),
        )
        m._keep(d)
        return m


@dataclass
class WebhookDelivery(_Model):
    """One entry of the webhook delivery log."""

    id: str
    job_id: str
    event_type: str
    status: str
    attempts: int = 0
    disabled: bool = False
    url_host: Optional[str] = None
    last_status: Optional[int] = None
    last_error: Optional[str] = None
    delivered_at: Optional[str] = None
    created_at: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> WebhookDelivery:
        m = cls(
            id=_str(d, "id"),
            job_id=_str(d, "jobId"),
            event_type=_str(d, "eventType"),
            status=_str(d, "status"),
            attempts=_int(d, "attempts"),
            disabled=_bool(d, "disabled"),
            url_host=_opt_str(d, "urlHost"),
            last_status=_opt_int(d, "lastStatus"),
            last_error=_opt_str(d, "lastError"),
            delivered_at=_opt_str(d, "deliveredAt"),
            created_at=_opt_str(d, "createdAt"),
        )
        m._keep(d)
        return m


@dataclass
class WebhookTestResult(_Model):
    """``POST /webhooks/test``. ``status_code`` is 0 when the receiver gave no response."""

    delivered: bool
    status_code: int
    latency_ms: Optional[int] = None
    error: Optional[str] = None
    request_id: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any], request_id: Optional[str] = None) -> WebhookTestResult:
        m = cls(
            delivered=_bool(d, "delivered"),
            status_code=_int(d, "statusCode"),
            latency_ms=_opt_int(d, "latencyMs"),
            error=_opt_str(d, "error"),
            request_id=request_id,
        )
        m._keep(d)
        return m


# --------------------------------------------------------------------------------------
# Request parameters


@dataclass
class AudioTrack:
    """An extra audio track (up to 16) for ``jobs.create`` / ``create_from_url`` / ``process``.

    Upload flow: pass ``file`` (path, bytes or binary file object; uploaded by the SDK).
    URL flow: pass ``url`` (and ``download_token`` when the host needs one).
    """

    file: Any = None
    url: Optional[str] = None
    file_name: Optional[str] = None
    label: Optional[str] = None
    sync_mode: Optional[str] = None
    offset_ms: Optional[int] = None
    per_channel_transcription: Optional[bool] = None
    channels: Optional[List[int]] = None
    download_token: Optional[str] = None


@dataclass
class BatchClip:
    """One clip of ``batches.create``."""

    source_url: str
    file_name: Optional[str] = None
    download_token: Optional[str] = None
    provider: Optional[str] = None
    metadata: Optional[Dict[str, str]] = None


AudioTrackParam = Union[AudioTrack, Mapping[str, Any]]
BatchClipParam = Union[BatchClip, Mapping[str, Any]]
