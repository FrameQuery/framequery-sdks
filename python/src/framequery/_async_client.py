"""Asynchronous client (asyncio). Same surface as :class:`FrameQuery`, as coroutines."""

from __future__ import annotations

import asyncio
import inspect
import time
from typing import (
    Any,
    Awaitable,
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
from ._pagination import AsyncJobPager
from ._polling import next_poll_interval
from ._uploads import (
    ProgressCallback,
    default_file_name,
    open_async_source,
    plan_single_put,
    plan_upload,
    round_chunk_size,
    run_plan_async,
)
from .webhooks import DEFAULT_TOLERANCE, HeadersLike, Payload

__all__ = ["AsyncFrameQuery"]

TextFormat = Literal["srt", "vtt", "txt"]
JobCallback = Callable[[Job], Any]


async def _call(callback: Optional[Callable[..., Any]], *args: Any) -> None:
    if callback is not None:
        result = callback(*args)
        if inspect.isawaitable(result):
            await result


class AsyncFrameQuery:
    """FrameQuery API client (asyncio).

    ::

        async with AsyncFrameQuery() as fq:
            result = await fq.process("https://cdn.example.com/keynote.mp4")

    Callbacks (``on_progress``, ``on_upload_progress``) may be plain functions or coroutines.
    """

    jobs: AsyncJobsResource
    batches: AsyncBatchesResource
    pricing: AsyncPricingResource
    formats: AsyncFormatsResource
    quota: AsyncQuotaResource
    webhooks: AsyncWebhooksResource

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: Optional[str] = None,
        webhook_secret: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        default_headers: Optional[Mapping[str, str]] = None,
        http_client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self._config = ClientConfig(
            api_key, base_url, webhook_secret, timeout, max_retries, default_headers
        )
        self._owns_http = http_client is None
        self._http = http_client if http_client is not None else httpx.AsyncClient(timeout=timeout)
        self._sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep
        self._clock: Callable[[], float] = time.monotonic
        self.jobs = AsyncJobsResource(self)
        self.batches = AsyncBatchesResource(self)
        self.pricing = AsyncPricingResource(self)
        self.formats = AsyncFormatsResource(self)
        self.quota = AsyncQuotaResource(self)
        self.webhooks = AsyncWebhooksResource(self)

    @property
    def base_url(self) -> str:
        return self._config.base_url

    @property
    def max_retries(self) -> int:
        return self._config.max_retries

    async def aclose(self) -> None:
        """Close the underlying ``httpx.AsyncClient`` (only if the SDK created it)."""
        if self._owns_http:
            await self._http.aclose()

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.aclose()

    async def _request(self, spec: RequestSpec) -> httpx.Response:
        config = self._config
        headers = config.headers_for(spec)
        url = config.url(spec.path)
        params = config.query_for(spec)
        body = config.body_for(spec)
        attempt = 0
        while True:
            attempt += 1
            error: APIError
            try:
                response = await self._http.request(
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
            await self._sleep(delay)

    async def _data(self, spec: RequestSpec) -> tuple[Dict[str, Any], Optional[str]]:
        return envelope(await self._request(spec))

    async def process(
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
        """See :meth:`FrameQuery.process`. Transcript and scenes are fetched concurrently."""
        if p.is_url(source):
            job = await self.jobs.create_from_url(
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
            job = await self.jobs.create(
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
        job = await self.jobs.wait(
            job.job_id, timeout=timeout, poll_interval=poll_interval, on_progress=on_progress
        )
        if job.state == "cancelled":
            raise JobCancelledError(job)
        if job.state != "completed":
            raise JobFailedError(job)

        async def none() -> None:
            return None

        transcript_task = (
            self.jobs.transcript(job.job_id)
            if job.stages.transcript.status == "completed"
            else none()
        )
        scenes_task = (
            self.jobs.scenes(job.job_id) if job.stages.vision.status == "completed" else none()
        )
        transcript, scenes = await asyncio.gather(transcript_task, scenes_task)
        return ProcessResult(job=job, transcript=transcript, scenes=scenes)


class _AsyncResource:
    def __init__(self, client: AsyncFrameQuery) -> None:
        self._client = client


class AsyncJobsResource(_AsyncResource):
    """``fq.jobs`` (async)."""

    async def create(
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
        """See :meth:`JobsResource.create`; also accepts an async iterable of ``bytes``."""
        source = open_async_source(file, file_size_bytes)
        try:
            job = await self.create_upload(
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
                await self._upload_audio_tracks(target, audio_tracks)
            await run_plan_async(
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

    async def _upload_audio_tracks(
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
            src = open_async_source(track_file)
            try:
                await run_plan_async(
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

    async def create_upload(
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
        data, request_id = await self._client._data(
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

    async def create_from_url(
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
        data, request_id = await self._client._data(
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

    async def get(self, job_id: str, *, include: Union[str, Sequence[str], None] = "none") -> Job:
        data, request_id = await self._client._data(p.get_spec(job_id, include))
        return Job.from_dict(data, request_id)

    def list(
        self,
        *,
        state: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> AsyncJobPager:
        """``async for job in fq.jobs.list()`` walks every page; ``await`` gives the first."""

        async def fetch(next_cursor: Optional[str]) -> Dict[str, Any]:
            spec = p.list_spec(state=state, limit=limit, cursor=next_cursor)
            payload = (await self._client._request(spec)).json()
            return payload if isinstance(payload, dict) else {}

        async def first() -> Dict[str, Any]:
            return await fetch(cursor)

        return AsyncJobPager(first, fetch)

    async def cancel(self, job_id: str) -> Job:
        data, request_id = await self._client._data(p.cancel_spec(job_id))
        return Job.from_dict(data, request_id)

    async def wait(
        self,
        job_id: str,
        *,
        timeout: Optional[float] = DEFAULT_WAIT_TIMEOUT,
        poll_interval: Optional[float] = None,
        on_progress: Optional[JobCallback] = None,
    ) -> Job:
        client = self._client
        deadline = None if timeout is None else client._clock() + timeout
        sleeps = 0
        while True:
            job = await self.get(job_id)
            await _call(on_progress, job)
            if job.is_terminal:
                return job
            now = client._clock()
            if deadline is not None and now >= deadline:
                raise WaitTimeoutError(job, timeout)
            interval = next_poll_interval(job, poll_interval, sleeps)
            if deadline is not None:
                interval = min(interval, deadline - now)
            sleeps += 1
            await client._sleep(interval)

    @overload
    async def transcript(
        self, job_id: str, *, format: Literal["json"] | None = None, track: Optional[int] = None
    ) -> Transcript: ...

    @overload
    async def transcript(
        self, job_id: str, *, format: TextFormat, track: Optional[int] = None
    ) -> str: ...

    async def transcript(
        self, job_id: str, *, format: Optional[str] = None, track: Optional[int] = None
    ) -> Union[Transcript, str]:
        spec = p.transcript_spec(job_id, format=format, track=track)
        response = await self._client._request(spec)
        if spec.text:
            return response.text
        data, request_id = envelope(response)
        return Transcript.from_dict(data, request_id)

    async def scenes(self, job_id: str) -> List[Scene]:
        data, _ = await self._client._data(p.scenes_spec(job_id))
        scenes = data.get("scenes")
        items = scenes if isinstance(scenes, list) else []
        return [Scene.from_dict(x) for x in items if isinstance(x, dict)]


class AsyncBatchesResource(_AsyncResource):
    async def create(
        self,
        clips: Sequence[BatchClipParam],
        *,
        mode: str = "independent",
        processing_mode: Optional[str] = None,
        callback_url: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Batch:
        data, request_id = await self._client._data(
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


class AsyncPricingResource(_AsyncResource):
    async def get(self) -> Pricing:
        data, request_id = await self._client._data(p.PRICING_SPEC)
        return Pricing.from_dict(data, request_id)

    async def estimate(
        self,
        duration_seconds: float,
        *,
        processing_mode: Optional[str] = None,
        tier: Optional[str] = None,
        audio_tracks: Optional[int] = None,
        prior_usage_seconds: Optional[int] = None,
    ) -> PriceEstimate:
        data, request_id = await self._client._data(
            p.estimate_spec(
                duration_seconds,
                processing_mode=processing_mode,
                tier=tier,
                audio_tracks=audio_tracks,
                prior_usage_seconds=prior_usage_seconds,
            )
        )
        return PriceEstimate.from_dict(data, request_id)


class AsyncFormatsResource(_AsyncResource):
    async def list(self) -> Formats:
        data, request_id = await self._client._data(p.FORMATS_SPEC)
        return Formats.from_dict(data, request_id)


class AsyncQuotaResource(_AsyncResource):
    async def get(self) -> Quota:
        data, request_id = await self._client._data(p.QUOTA_SPEC)
        return Quota.from_dict(data, request_id)


class AsyncWebhooksResource(_AsyncResource):
    def verify(
        self,
        payload: Payload,
        headers: HeadersLike,
        secret: Optional[str] = None,
        *,
        tolerance: float = DEFAULT_TOLERANCE,
    ) -> None:
        """Verification is local and synchronous, also on the async client."""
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
        return _webhooks.unwrap(
            payload, headers, secret or self._client._config.webhook_secret, tolerance=tolerance
        )

    async def list_deliveries(self, *, job_id: Optional[str] = None) -> List[WebhookDelivery]:
        items, _ = envelope_list(await self._client._request(p.deliveries_spec(job_id)))
        return [WebhookDelivery.from_dict(x) for x in items]

    async def send_test(self, url: str) -> WebhookTestResult:
        data, request_id = await self._client._data(p.send_test_spec(url))
        return WebhookTestResult.from_dict(data, request_id)
