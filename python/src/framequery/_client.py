"""Synchronous client."""

from __future__ import annotations

import time
from typing import (
    Any,
    Callable,
    Dict,
    List,
    Literal,
    Mapping,
    Optional,
    Sequence,
    Union,
    overload,
)

import httpx
from typing_extensions import Self

from . import _params as p
from . import webhooks as _webhooks
from ._base import (
    ClientConfig,
    RequestSpec,
    envelope,
    envelope_list,
    log_request,
    log_retry,
)
from ._constants import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_MAX_RETRIES,
    DEFAULT_RESUMABLE_THRESHOLD,
    DEFAULT_TIMEOUT,
    DEFAULT_WAIT_TIMEOUT,
)
from ._errors import APIError, JobCancelledError, JobFailedError, UploadError, WaitTimeoutError
from ._models import (
    AudioTrackParam,
    Batch,
    BatchClipParam,
    Formats,
    Job,
    PriceEstimate,
    Pricing,
    ProcessResult,
    Quota,
    Scene,
    Transcript,
    UploadTarget,
    WebhookDelivery,
    WebhookEvent,
    WebhookTestResult,
)
from ._pagination import JobPage
from ._polling import next_poll_interval
from ._uploads import (
    ProgressCallback,
    default_file_name,
    open_source,
    plan_single_put,
    plan_upload,
    round_chunk_size,
    run_plan_sync,
)
from .webhooks import DEFAULT_TOLERANCE, HeadersLike, Payload

__all__ = ["FrameQuery"]

TextFormat = Literal["srt", "vtt", "txt"]
JobCallback = Callable[[Job], Any]


class FrameQuery:
    """FrameQuery API client (sync).

    ::

        from framequery import FrameQuery

        fq = FrameQuery()  # reads FRAMEQUERY_API_KEY
        result = fq.process("interview.mp4")
        print(result.transcript.text if result.transcript else "no speech")

    The key is optional at construction: keyless endpoints (``pricing``, ``formats``) and
    webhook verification work without one; the first call that needs it raises
    :class:`AuthenticationError` before any network I/O.
    """

    jobs: JobsResource
    batches: BatchesResource
    pricing: PricingResource
    formats: FormatsResource
    quota: QuotaResource
    webhooks: WebhooksResource

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: Optional[str] = None,
        webhook_secret: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        default_headers: Optional[Mapping[str, str]] = None,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self._config = ClientConfig(
            api_key, base_url, webhook_secret, timeout, max_retries, default_headers
        )
        self._owns_http = http_client is None
        self._http = http_client if http_client is not None else httpx.Client(timeout=timeout)
        self._sleep: Callable[[float], Any] = time.sleep
        self._clock: Callable[[], float] = time.monotonic
        self.jobs = JobsResource(self)
        self.batches = BatchesResource(self)
        self.pricing = PricingResource(self)
        self.formats = FormatsResource(self)
        self.quota = QuotaResource(self)
        self.webhooks = WebhooksResource(self)

    @property
    def base_url(self) -> str:
        return self._config.base_url

    @property
    def max_retries(self) -> int:
        return self._config.max_retries

    # -- lifecycle ----------------------------------------------------------------------

    def close(self) -> None:
        """Close the underlying ``httpx.Client`` (only if the SDK created it)."""
        if self._owns_http:
            self._http.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    # -- transport ----------------------------------------------------------------------

    def _request(self, spec: RequestSpec) -> httpx.Response:
        config = self._config
        headers = config.headers_for(spec)  # raises AuthenticationError before any I/O
        url = config.url(spec.path)
        params = config.query_for(spec)
        body = config.body_for(spec)
        attempt = 0
        while True:
            attempt += 1
            error: APIError
            try:
                response = self._http.request(
                    spec.method,
                    url,
                    params=params,
                    json=body,
                    headers=headers,
                    timeout=config.timeout,
                )
            except httpx.TransportError as exc:
                log_request(spec, attempt, None, None)
                error = config.error_from_exception(exc)
            else:
                log_request(
                    spec, attempt, response.status_code, response.headers.get("x-request-id")
                )
                if response.is_success:
                    return response
                error = config.error_from_response(response)
            delay = config.retry_delay(spec, error, attempt)
            if delay is None:
                raise error
            log_retry(spec, error, attempt, delay)
            self._sleep(delay)

    def _data(self, spec: RequestSpec) -> tuple[Dict[str, Any], Optional[str]]:
        return envelope(self._request(spec))

    # -- process ------------------------------------------------------------------------

    def process(
        self,
        source: Any,
        *,
        processing_mode: Optional[str] = None,
        callback_url: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        audio_tracks: Optional[Sequence[AudioTrackParam]] = None,
        idempotency_key: Optional[str] = None,
        file_name: Optional[str] = None,
        file_size_bytes: Optional[int] = None,
        download_token: Optional[str] = None,
        provider: Optional[str] = None,
        timeout: Optional[float] = DEFAULT_WAIT_TIMEOUT,
        poll_interval: Optional[float] = None,
        on_progress: Optional[JobCallback] = None,
        on_upload_progress: Optional[ProgressCallback] = None,
        chunk_size: Optional[int] = None,
        resumable_threshold: Optional[int] = None,
    ) -> ProcessResult:
        """Create a job (an http(s) URL is fetched by the server; anything else is uploaded),
        wait for it, and fetch its results.

        Raises :class:`JobFailedError` (failed / expired), :class:`JobCancelledError` or
        :class:`WaitTimeoutError`. A stage that did not run gives ``None``.
        """
        if p.is_url(source):
            job = self.jobs.create_from_url(
                str(source),
                file_name=file_name,
                download_token=download_token,
                provider=provider,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                audio_tracks=audio_tracks,
                idempotency_key=idempotency_key,
            )
        else:
            job = self.jobs.create(
                source,
                file_name=file_name,
                file_size_bytes=file_size_bytes,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                audio_tracks=audio_tracks,
                idempotency_key=idempotency_key,
                on_upload_progress=on_upload_progress,
                chunk_size=chunk_size,
                resumable_threshold=resumable_threshold,
            )
        job = self.jobs.wait(
            job.job_id, timeout=timeout, poll_interval=poll_interval, on_progress=on_progress
        )
        if job.state == "cancelled":
            raise JobCancelledError(job)
        if job.state != "completed":
            raise JobFailedError(job)
        transcript = (
            self.jobs.transcript(job.job_id)
            if job.stages.transcript.status == "completed"
            else None
        )
        scenes = self.jobs.scenes(job.job_id) if job.stages.vision.status == "completed" else None
        return ProcessResult(job=job, transcript=transcript, scenes=scenes)


class _Resource:
    def __init__(self, client: FrameQuery) -> None:
        self._client = client


class JobsResource(_Resource):
    """``fq.jobs``: create, inspect, wait for, list and cancel jobs; read results."""

    def create(
        self,
        file: Any,
        *,
        file_name: Optional[str] = None,
        file_size_bytes: Optional[int] = None,
        processing_mode: Optional[str] = None,
        callback_url: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        audio_tracks: Optional[Sequence[AudioTrackParam]] = None,
        idempotency_key: Optional[str] = None,
        on_upload_progress: Optional[ProgressCallback] = None,
        chunk_size: Optional[int] = None,
        resumable_threshold: Optional[int] = None,
    ) -> Job:
        """Create a job and upload ``file`` straight to Google Cloud Storage.

        ``file`` is a path, ``bytes``, a binary file object or an iterable of ``bytes``. Files
        are streamed (never read whole); large ones use a resumable session. Returns the Job
        (state ``awaiting_upload`` as created; processing starts once the upload lands).
        """
        source = open_source(file, file_size_bytes)
        try:
            job = self.create_upload(
                file_name=file_name or default_file_name(file),
                file_size_bytes=source.size,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                audio_tracks=audio_tracks,
                idempotency_key=idempotency_key,
            )
            target = job.upload
            if target is None or not target.url:
                raise UploadError("The create response carried no upload URL.")
            if audio_tracks:
                self._upload_audio_tracks(target, audio_tracks)
            run_plan_sync(
                plan_upload(
                    target.url,
                    target.resumable_url,
                    target.headers,
                    source.size,
                    source.seekable,
                    round_chunk_size(chunk_size) if chunk_size else DEFAULT_CHUNK_SIZE,
                    resumable_threshold
                    if resumable_threshold is not None
                    else DEFAULT_RESUMABLE_THRESHOLD,
                ),
                source,
                self._client._http,
                sleep=self._client._sleep,
                on_progress=on_upload_progress,
                banned_headers=frozenset(k.lower() for k in self._client._config.default_headers),
            )
        finally:
            source.close()
        return job

    def _upload_audio_tracks(
        self, target: UploadTarget, audio_tracks: Sequence[AudioTrackParam]
    ) -> None:
        urls = {u.index: u.upload_url for u in target.audio_track_upload_urls}
        for index, track in enumerate(audio_tracks):
            track_file = p.audio_track_file(track)
            if track_file is None:
                continue
            url = urls.get(index)
            if not url:
                raise UploadError(
                    f"The create response carried no upload URL for audio track {index}."
                )
            src = open_source(track_file)
            try:
                run_plan_sync(
                    plan_single_put(url, target.audio_upload_headers, src.size, src.seekable),
                    src,
                    self._client._http,
                    sleep=self._client._sleep,
                    on_progress=None,
                    banned_headers=frozenset(
                        k.lower() for k in self._client._config.default_headers
                    ),
                )
            finally:
                src.close()

    def create_upload(
        self,
        *,
        file_name: str,
        file_size_bytes: Optional[int] = None,
        processing_mode: Optional[str] = None,
        callback_url: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        audio_tracks: Optional[Sequence[AudioTrackParam]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Job:
        """``POST /jobs`` without uploading: ``job.upload`` holds the signed targets."""
        data, request_id = self._client._data(
            p.create_upload_spec(
                file_name=file_name,
                file_size_bytes=file_size_bytes,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                audio_tracks=audio_tracks,
                idempotency_key=idempotency_key,
            )
        )
        return Job.from_dict(data, request_id)

    def create_from_url(
        self,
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
    ) -> Job:
        """``POST /jobs/from-url``: the server fetches the media (state ``queued``)."""
        data, request_id = self._client._data(
            p.create_from_url_spec(
                url,
                file_name=file_name,
                download_token=download_token,
                provider=provider,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                audio_tracks=audio_tracks,
                idempotency_key=idempotency_key,
            )
        )
        return Job.from_dict(data, request_id)

    def get(self, job_id: str, *, include: Union[str, Sequence[str], None] = "none") -> Job:
        """``GET /jobs/{id}``. ``include="scenes,transcript"`` embeds ``processedData``
        (readable through ``job.to_dict()``); the default ``"none"`` keeps polls small."""
        data, request_id = self._client._data(p.get_spec(job_id, include))
        return Job.from_dict(data, request_id)

    def list(
        self,
        *,
        state: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> JobPage:
        """First page of jobs, newest first. Iterate it to walk every page."""

        def fetch(next_cursor: Optional[str]) -> Dict[str, Any]:
            spec = p.list_spec(state=state, limit=limit, cursor=next_cursor)
            payload = self._client._request(spec).json()
            return payload if isinstance(payload, dict) else {}

        return JobPage(fetch(cursor), fetch)

    def cancel(self, job_id: str) -> Job:
        """``POST /jobs/{id}/cancel``. Completed stages stay charged and readable."""
        data, request_id = self._client._data(p.cancel_spec(job_id))
        return Job.from_dict(data, request_id)

    def wait(
        self,
        job_id: str,
        *,
        timeout: Optional[float] = DEFAULT_WAIT_TIMEOUT,
        poll_interval: Optional[float] = None,
        on_progress: Optional[JobCallback] = None,
    ) -> Job:
        """Poll until the job is terminal and return it (``timeout`` seconds, ``None`` = no
        deadline). Never raises for ``failed`` / ``cancelled`` / ``expired``: branch on
        ``job.state``. Raises :class:`WaitTimeoutError` (with the last Job) at the deadline."""
        client = self._client
        deadline = None if timeout is None else client._clock() + timeout
        sleeps = 0
        while True:
            job = self.get(job_id)
            if on_progress is not None:
                on_progress(job)
            if job.is_terminal:
                return job
            now = client._clock()
            if deadline is not None and now >= deadline:
                raise WaitTimeoutError(job, timeout)
            interval = next_poll_interval(job, poll_interval, sleeps)
            if deadline is not None:
                interval = min(interval, deadline - now)
            sleeps += 1
            client._sleep(interval)

    @overload
    def transcript(
        self, job_id: str, *, format: Literal["json"] | None = None, track: Optional[int] = None
    ) -> Transcript: ...

    @overload
    def transcript(
        self, job_id: str, *, format: TextFormat, track: Optional[int] = None
    ) -> str: ...

    def transcript(
        self, job_id: str, *, format: Optional[str] = None, track: Optional[int] = None
    ) -> Union[Transcript, str]:
        """The transcript as a :class:`Transcript`, or as ``srt`` / ``vtt`` / ``txt`` text
        rendered by the server (multi-track jobs need ``track`` for text formats).

        Raises :class:`ResultsNotReadyError` (try again later) or
        :class:`ResultsUnavailableError` (it will never exist; see ``reason``)."""
        spec = p.transcript_spec(job_id, format=format, track=track)
        response = self._client._request(spec)
        if spec.text:
            return response.text
        data, request_id = envelope(response)
        return Transcript.from_dict(data, request_id)

    def scenes(self, job_id: str) -> List[Scene]:
        """Detected scenes with captions (empty when the video has no cuts)."""
        data, _ = self._client._data(p.scenes_spec(job_id))
        scenes = data.get("scenes")
        items = scenes if isinstance(scenes, list) else []
        return [Scene.from_dict(x) for x in items if isinstance(x, dict)]


class BatchesResource(_Resource):
    """``fq.batches``: up to 100 URL clips in one request."""

    def create(
        self,
        clips: Sequence[BatchClipParam],
        *,
        mode: str = "independent",
        processing_mode: Optional[str] = None,
        callback_url: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Batch:
        """``POST /jobs/batch``. ``mode="continuous"`` joins the clips into one job."""
        data, request_id = self._client._data(
            p.batch_spec(
                clips,
                mode=mode,
                processing_mode=processing_mode,
                callback_url=callback_url,
                metadata=metadata,
                idempotency_key=idempotency_key,
            )
        )
        return Batch.from_dict(data, request_id)


class PricingResource(_Resource):
    """``fq.pricing`` (keyless)."""

    def get(self) -> Pricing:
        """The live price table (US cents per footage-hour)."""
        data, request_id = self._client._data(p.PRICING_SPEC)
        return Pricing.from_dict(data, request_id)

    def estimate(
        self,
        duration_seconds: float,
        *,
        processing_mode: Optional[str] = None,
        tier: Optional[str] = None,
        audio_tracks: Optional[int] = None,
        prior_usage_seconds: Optional[int] = None,
    ) -> PriceEstimate:
        """The exact charge for one job, computed by the billing code itself."""
        data, request_id = self._client._data(
            p.estimate_spec(
                duration_seconds,
                processing_mode=processing_mode,
                tier=tier,
                audio_tracks=audio_tracks,
                prior_usage_seconds=prior_usage_seconds,
            )
        )
        return PriceEstimate.from_dict(data, request_id)


class FormatsResource(_Resource):
    """``fq.formats`` (keyless)."""

    def list(self) -> Formats:
        """Accepted formats and size limits."""
        data, request_id = self._client._data(p.FORMATS_SPEC)
        return Formats.from_dict(data, request_id)


class QuotaResource(_Resource):
    """``fq.quota``: credits and usage."""

    def get(self) -> Quota:
        data, request_id = self._client._data(p.QUOTA_SPEC)
        return Quota.from_dict(data, request_id)


class WebhooksResource(_Resource):
    """``fq.webhooks``: verify deliveries and read the delivery log."""

    def verify(
        self,
        payload: Payload,
        headers: HeadersLike,
        secret: Optional[str] = None,
        *,
        tolerance: float = DEFAULT_TOLERANCE,
    ) -> None:
        """Verify a delivery with ``secret`` or the client's ``webhook_secret``."""
        _webhooks.verify(
            payload, headers, secret or self._client._config.webhook_secret, tolerance=tolerance
        )

    def unwrap(
        self,
        payload: Payload,
        headers: HeadersLike,
        secret: Optional[str] = None,
        *,
        tolerance: float = DEFAULT_TOLERANCE,
    ) -> WebhookEvent:
        """Verify, then parse the delivery into a :class:`WebhookEvent`."""
        return _webhooks.unwrap(
            payload, headers, secret or self._client._config.webhook_secret, tolerance=tolerance
        )

    def list_deliveries(self, *, job_id: Optional[str] = None) -> List[WebhookDelivery]:
        """The last 100 deliveries, newest first."""
        items, _ = envelope_list(self._client._request(p.deliveries_spec(job_id)))
        return [WebhookDelivery.from_dict(x) for x in items]

    def send_test(self, url: str) -> WebhookTestResult:
        """Send a signed ``webhook.test`` event to ``url`` and report the attempt."""
        data, request_id = self._client._data(p.send_test_spec(url))
        return WebhookTestResult.from_dict(data, request_id)
