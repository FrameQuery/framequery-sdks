"""Request builders shared by the sync and async clients (wire names, DESIGN.md section 3.1)."""

from __future__ import annotations

from dataclasses import fields, is_dataclass
from typing import Any, Dict, List, Mapping, Optional, Sequence, Union

from ._base import RequestSpec, new_idempotency_key, path_segment
from ._models import AudioTrack, AudioTrackParam, BatchClip, BatchClipParam

_AUDIO_FIELDS = {
    "file_name": "fileName",
    "url": "url",
    "download_token": "downloadToken",
    "sync_mode": "syncMode",
    "offset_ms": "offsetMs",
    "label": "label",
    "per_channel_transcription": "perChannelTranscription",
    "channels": "channels",
}

_CLIP_FIELDS = {
    "source_url": "sourceUrl",
    "file_name": "fileName",
    "download_token": "downloadToken",
    "provider": "provider",
    "metadata": "metadata",
}


def _as_mapping(value: Any) -> Mapping[str, Any]:
    if is_dataclass(value) and not isinstance(value, type):
        return {f.name: getattr(value, f.name) for f in fields(value)}
    if isinstance(value, Mapping):
        return value
    raise TypeError(f"expected a mapping or dataclass, got {type(value).__name__}")


def _wire(mapping: Mapping[str, Any], names: Mapping[str, str]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for py_name, wire_name in names.items():
        value = mapping.get(py_name)
        if value is None:
            continue
        out[wire_name] = list(value) if wire_name == "channels" else value
    return out


def audio_track_file(track: AudioTrackParam) -> Any:
    return _as_mapping(track).get("file")


def audio_tracks_body(
    tracks: Optional[Sequence[AudioTrackParam]], *, upload: bool
) -> Optional[List[Dict[str, Any]]]:
    """``audioTracks[]``. Upload flow: ``fileName`` defaults to the track file's name."""
    if tracks is None:
        return None
    from ._uploads import default_file_name  # local import: avoids a cycle

    out: List[Dict[str, Any]] = []
    for track in tracks:
        mapping = dict(_as_mapping(track))
        if upload and mapping.get("file_name") is None and mapping.get("file") is not None:
            mapping["file_name"] = default_file_name(mapping["file"])
        out.append(_wire(mapping, _AUDIO_FIELDS))
    return out


def clips_body(clips: Sequence[BatchClipParam]) -> List[Dict[str, Any]]:
    return [_wire(_as_mapping(clip), _CLIP_FIELDS) for clip in clips]


def _put(body: Dict[str, Any], key: str, value: Any) -> None:
    if value is not None:
        body[key] = value


def create_upload_spec(
    *,
    file_name: str,
    file_size_bytes: Optional[int] = None,
    processing_mode: Optional[str] = None,
    callback_url: Optional[str] = None,
    metadata: Optional[Mapping[str, str]] = None,
    audio_tracks: Optional[Sequence[AudioTrackParam]] = None,
    idempotency_key: Optional[str] = None,
) -> RequestSpec:
    body: Dict[str, Any] = {"fileName": file_name}
    _put(body, "fileSizeBytes", file_size_bytes)
    _put(body, "processingMode", processing_mode)
    _put(body, "callbackUrl", callback_url)
    _put(body, "metadata", dict(metadata) if metadata is not None else None)
    _put(body, "audioTracks", audio_tracks_body(audio_tracks, upload=True))
    return RequestSpec(
        "POST", "/jobs", body=body, idempotency_key=idempotency_key or new_idempotency_key()
    )


def create_from_url_spec(
    url: str,
    *,
    file_name: Optional[str] = None,
    download_token: Optional[str] = None,
    provider: Optional[str] = None,
    processing_mode: Optional[str] = None,
    callback_url: Optional[str] = None,
    metadata: Optional[Mapping[str, str]] = None,
    audio_tracks: Optional[Sequence[AudioTrackParam]] = None,
    idempotency_key: Optional[str] = None,
) -> RequestSpec:
    body: Dict[str, Any] = {"url": str(url)}
    _put(body, "fileName", file_name)
    _put(body, "downloadToken", download_token)
    _put(body, "provider", provider)
    _put(body, "processingMode", processing_mode)
    _put(body, "callbackUrl", callback_url)
    _put(body, "metadata", dict(metadata) if metadata is not None else None)
    _put(body, "audioTracks", audio_tracks_body(audio_tracks, upload=False))
    return RequestSpec(
        "POST",
        "/jobs/from-url",
        body=body,
        idempotency_key=idempotency_key or new_idempotency_key(),
    )


def batch_spec(
    clips: Sequence[BatchClipParam],
    *,
    mode: str = "independent",
    processing_mode: Optional[str] = None,
    callback_url: Optional[str] = None,
    metadata: Optional[Mapping[str, str]] = None,
    idempotency_key: Optional[str] = None,
) -> RequestSpec:
    body: Dict[str, Any] = {"clips": clips_body(clips), "mode": mode}
    _put(body, "processingMode", processing_mode)
    _put(body, "callbackUrl", callback_url)
    _put(body, "metadata", dict(metadata) if metadata is not None else None)
    return RequestSpec(
        "POST", "/jobs/batch", body=body, idempotency_key=idempotency_key or new_idempotency_key()
    )


def get_spec(job_id: str, include: Union[str, Sequence[str], None] = "none") -> RequestSpec:
    if include is None or include == "":
        include = "none"
    if not isinstance(include, str):
        include = ",".join(include)
    return RequestSpec("GET", f"/jobs/{path_segment(job_id)}", query={"include": include})


def list_spec(
    *, state: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None
) -> RequestSpec:
    return RequestSpec("GET", "/jobs", query={"state": state, "limit": limit, "cursor": cursor})


def cancel_spec(job_id: str) -> RequestSpec:
    return RequestSpec("POST", f"/jobs/{path_segment(job_id)}/cancel")


TEXT_FORMATS = ("srt", "vtt", "txt")


def transcript_spec(
    job_id: str, *, format: Optional[str] = None, track: Optional[int] = None
) -> RequestSpec:
    if format not in (None, "json") and format not in TEXT_FORMATS:
        raise ValueError(f"format must be one of json, srt, vtt, txt (got {format!r})")
    text = format in TEXT_FORMATS
    return RequestSpec(
        "GET",
        f"/jobs/{path_segment(job_id)}/transcript",
        query={"format": format if text else None, "track": track},
        text=text,
    )


def scenes_spec(job_id: str) -> RequestSpec:
    return RequestSpec("GET", f"/jobs/{path_segment(job_id)}/scenes")


def estimate_spec(
    duration_seconds: float,
    *,
    processing_mode: Optional[str] = None,
    tier: Optional[str] = None,
    audio_tracks: Optional[int] = None,
    prior_usage_seconds: Optional[int] = None,
) -> RequestSpec:
    return RequestSpec(
        "GET",
        "/pricing/estimate",
        query={
            "durationSeconds": duration_seconds,
            "mode": processing_mode,
            "tier": tier,
            "audioTracks": audio_tracks,
            "priorUsageSeconds": prior_usage_seconds,
        },
        auth=False,
    )


PRICING_SPEC = RequestSpec("GET", "/pricing", auth=False)
FORMATS_SPEC = RequestSpec("GET", "/formats", auth=False)
QUOTA_SPEC = RequestSpec("GET", "/quota")


def deliveries_spec(job_id: Optional[str] = None) -> RequestSpec:
    return RequestSpec("GET", "/webhooks/deliveries", query={"jobId": job_id})


def send_test_spec(url: str) -> RequestSpec:
    return RequestSpec("POST", "/webhooks/test", body={"url": url})


def is_url(source: Any) -> bool:
    """``process()`` dispatch: an http(s) URL string or an ``httpx.URL``."""
    import httpx

    if isinstance(source, httpx.URL):
        return True
    return isinstance(source, str) and source[:8].lower().startswith(("http://", "https://"))


__all__ = [
    "AudioTrack",
    "BatchClip",
]
