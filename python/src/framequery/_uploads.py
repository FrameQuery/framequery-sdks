"""Direct-to-GCS uploads (DESIGN.md section 9).

The upload algorithm is written once, as a generator that yields I/O *actions* (HTTP request,
sleep, read from a stream, progress callback) and receives their outcomes. The sync and async
clients each run it with a small driver, so both behave identically.
"""

from __future__ import annotations

import asyncio
import inspect
import io
import logging
import os
import re
from dataclasses import dataclass
from typing import (
    Any,
    AsyncIterable,
    AsyncIterator,
    Awaitable,
    Callable,
    Dict,
    Generator,
    Iterable,
    Iterator,
    Mapping,
    Optional,
    Tuple,
    Union,
)

import httpx

from ._base import backoff_delay
from ._constants import (
    CHUNK_GRANULARITY,
    STREAM_PIECE,
    UPLOAD_MAX_RETRIES,
    UPLOAD_TIMEOUT,
    USER_AGENT,
)
from ._errors import UploadError

logger = logging.getLogger("framequery")

ProgressCallback = Callable[[int, Optional[int]], Any]


# --------------------------------------------------------------------------------------
# Actions


class _StreamAll:
    """Body marker: stream the whole (non-seekable) source."""


STREAM_ALL = _StreamAll()

Body = Union[None, Tuple[int, int], bytes, _StreamAll]


@dataclass
class HttpAction:
    method: str
    url: str
    headers: Dict[str, str]
    body: Body


@dataclass
class HttpOutcome:
    status: int
    headers: Mapping[str, str]
    sent: int = 0


@dataclass
class SleepAction:
    seconds: float


@dataclass
class ReadAction:
    size: int


@dataclass
class ProgressAction:
    sent: int
    total: Optional[int]


Action = Union[HttpAction, SleepAction, ReadAction, ProgressAction]
Outcome = Union[HttpOutcome, BaseException, bytes, None]
Plan = Generator[Action, Any, None]


def _ok(out: Any) -> bool:
    return isinstance(out, HttpOutcome) and out.status in (200, 201)


def _exists(out: Any) -> bool:
    """412: the signed ``x-goog-if-generation-match: 0`` precondition failed, so the object is
    already stored (a retried or replayed upload of a single-use URL). The upload is complete."""
    return isinstance(out, HttpOutcome) and out.status == 412


def _retryable(out: Any) -> bool:
    if isinstance(out, BaseException):
        return True
    assert isinstance(out, HttpOutcome)
    return out.status in (408, 429) or 500 <= out.status <= 599


def upload_expired_message(job_id: str) -> str:
    return (
        f"The upload URLs of job {job_id} have expired. "
        "Create a new job with a new idempotency key."
    )


def _fail(out: Any, offset: int, what: str) -> UploadError:
    if isinstance(out, BaseException):
        detail = str(out) or type(out).__name__
        return UploadError(f"{what} failed: {detail}", status=None, offset=offset)
    assert isinstance(out, HttpOutcome)
    return UploadError(
        f"{what} failed with HTTP {out.status} at byte {offset}", status=out.status, offset=offset
    )


_RANGE = re.compile(r"bytes=(\d+)-(\d+)")


def _persisted(out: HttpOutcome) -> int:
    """Next offset from a 308's ``Range: bytes=0-<n>`` header (no header: nothing persisted)."""
    match = _RANGE.search(out.headers.get("range", "") or "")
    return int(match.group(2)) + 1 if match else 0


def round_chunk_size(chunk_size: int) -> int:
    """Round up to a multiple of 256 KiB (GCS requires it for every chunk but the last)."""
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    return -(-chunk_size // CHUNK_GRANULARITY) * CHUNK_GRANULARITY


# --------------------------------------------------------------------------------------
# The plan


def plan_single_put(
    url: str, headers: Mapping[str, str], size: Optional[int], seekable: bool
) -> Plan:
    """One ``PUT`` with the signed headers; retried from byte 0 when the source is seekable."""
    hdrs = dict(headers)
    if size is not None:
        hdrs["Content-Length"] = str(size)
    failures = 0
    while True:
        body: Body = (0, size) if seekable and size is not None else STREAM_ALL
        out = yield HttpAction("PUT", url, hdrs, body)
        if _ok(out) or _exists(out):
            assert isinstance(out, HttpOutcome)
            sent = size if size is not None else out.sent
            yield ProgressAction(sent, sent)
            return
        if seekable and _retryable(out) and failures < UPLOAD_MAX_RETRIES:
            failures += 1
            yield SleepAction(backoff_delay(failures))
            continue
        raise _fail(out, 0, "Upload")


def plan_upload(
    url: str,
    resumable_url: Optional[str],
    headers: Mapping[str, str],
    size: Optional[int],
    seekable: bool,
    chunk_size: int,
    threshold: int,
) -> Plan:
    if (size is not None and size <= threshold) or not resumable_url:
        yield from plan_single_put(url, headers, size, seekable)
    else:
        yield from plan_resumable(resumable_url, headers, size, seekable, chunk_size)


def plan_resumable(
    resumable_url: str,
    headers: Mapping[str, str],
    size: Optional[int],
    seekable: bool,
    chunk_size: int,
) -> Plan:
    # 1. Open the session.
    start_headers = dict(headers)
    start_headers["x-goog-resumable"] = "start"
    failures = 0
    while True:
        out = yield HttpAction("POST", resumable_url, start_headers, None)
        if _exists(out):
            if size is not None:
                yield ProgressAction(size, size)
            return
        if _ok(out):
            assert isinstance(out, HttpOutcome)
            session = out.headers.get("location")
            if not session:
                raise UploadError(
                    "Resumable session start returned no Location header", status=out.status
                )
            break
        if _retryable(out) and failures < UPLOAD_MAX_RETRIES:
            failures += 1
            yield SleepAction(backoff_delay(failures))
            continue
        raise _fail(out, 0, "Resumable session start")

    # 2. Send chunks.
    total = size  # None while a stream's length is unknown
    offset = 0
    acknowledged = 0  # highest offset GCS confirmed (for progress and the failure counter)
    failures = 0
    buf = b""
    buf_start = 0
    eof = False

    while True:
        if seekable:
            assert total is not None
            end = min(offset + chunk_size, total)
            body: Body = (offset, end)
        else:
            if offset < buf_start:
                raise UploadError(
                    "GCS asked to resend bytes a non-seekable stream no longer holds",
                    offset=offset,
                )
            buf = buf[offset - buf_start :]
            buf_start = offset
            # Hold one chunk plus one byte, so we know whether this chunk is the last one.
            while len(buf) < chunk_size + 1 and not eof:
                data = yield ReadAction(chunk_size + 1 - len(buf))
                if data:
                    buf += data
                else:
                    eof = True
            if eof:
                length = buf_start + len(buf)
                if total is not None and total != length:
                    raise UploadError(
                        f"The stream ended after {length} bytes; file_size_bytes said {total}",
                        offset=offset,
                    )
                total = length
            n = min(chunk_size, len(buf))
            body = bytes(buf[:n])
            end = offset + n

        known = total if total is not None else "*"
        content_range = f"bytes {offset}-{end - 1}/{known}" if end > offset else f"bytes */{known}"
        out = yield HttpAction(
            "PUT",
            session,
            {"Content-Range": content_range, "Content-Length": str(end - offset)},
            body,
        )

        if not _ok(out) and isinstance(out, HttpOutcome) and out.status == 308:
            offset = _persisted(out)
            if offset > acknowledged:
                acknowledged = offset
                failures = 0
                yield ProgressAction(offset, total)
            continue

        if not _ok(out) and _retryable(out):
            # Back off, then ask GCS how much it has (DESIGN.md 9, step 4).
            while True:
                failures += 1
                if failures > UPLOAD_MAX_RETRIES:
                    raise _fail(out, offset, "Upload")
                yield SleepAction(backoff_delay(failures))
                query_range = f"bytes */{total if total is not None else '*'}"
                out = yield HttpAction(
                    "PUT", session, {"Content-Range": query_range, "Content-Length": "0"}, None
                )
                if _ok(out) or _exists(out) or (isinstance(out, HttpOutcome) and out.status == 308):
                    break
                if not _retryable(out):
                    raise _fail(out, offset, "Upload status query")
            if isinstance(out, HttpOutcome) and out.status == 308:
                offset = _persisted(out)
                if offset > acknowledged:
                    acknowledged = offset
                    failures = 0
                    yield ProgressAction(offset, total)
                continue

        if _ok(out) or _exists(out):
            if total is None:  # finished by a status query before we saw EOF
                total = max(acknowledged, end)
            if total > acknowledged or total == 0:
                yield ProgressAction(total, total)
            return

        raise _fail(out, offset, "Upload")


# --------------------------------------------------------------------------------------
# Sources


def default_file_name(source: Any) -> str:
    if isinstance(source, (str, os.PathLike)):
        path = os.fsdecode(os.fspath(source))
        return os.path.basename(path) or "upload.bin"
    attr = getattr(source, "name", None)
    if isinstance(attr, str) and attr and not attr.startswith("<"):
        return os.path.basename(attr) or "upload.bin"
    return "upload.bin"


class SyncSource:
    """A sync upload source. Seekable sources read ``[start, end)`` ranges on demand."""

    size: Optional[int]
    seekable: bool

    def iter_range(self, start: int, end: int) -> Iterator[bytes]:
        raise NotImplementedError

    def read(self, n: int) -> bytes:
        raise NotImplementedError

    def iter_all(self) -> Iterator[bytes]:
        while True:
            data = self.read(STREAM_PIECE)
            if not data:
                return
            yield data

    def close(self) -> None:
        pass


class _BytesSource(SyncSource):
    def __init__(self, data: Union[bytes, bytearray, memoryview]) -> None:
        self._view = memoryview(data).cast("B")
        self.size = len(self._view)
        self.seekable = True

    def iter_range(self, start: int, end: int) -> Iterator[bytes]:
        for pos in range(start, end, STREAM_PIECE):
            yield bytes(self._view[pos : min(end, pos + STREAM_PIECE)])


class _FileSource(SyncSource):
    """A seekable binary file object (or a path, opened lazily and closed by us)."""

    def __init__(self, fileobj: Any = None, path: Optional[str] = None) -> None:
        self._path = path
        self._file: Any = fileobj
        self.seekable = True
        if path is not None:
            self.size = os.stat(path).st_size
            self._base = 0
        else:
            self._base = fileobj.tell()
            end = fileobj.seek(0, io.SEEK_END)
            fileobj.seek(self._base)
            self.size = end - self._base

    def _handle(self) -> Any:
        if self._file is None:
            assert self._path is not None
            self._file = open(self._path, "rb")  # noqa: SIM115 - closed in close()
        return self._file

    def read_at(self, pos: int, n: int) -> bytes:
        f = self._handle()
        f.seek(self._base + pos)
        data = f.read(n)
        return bytes(data) if data else b""

    def iter_range(self, start: int, end: int) -> Iterator[bytes]:
        pos = start
        while pos < end:
            data = self.read_at(pos, min(STREAM_PIECE, end - pos))
            if not data:
                raise UploadError(f"The file ended at byte {pos}, before its size of {self.size}")
            pos += len(data)
            yield data

    def close(self) -> None:
        if self._path is not None and self._file is not None:
            self._file.close()
            self._file = None


class _StreamSource(SyncSource):
    """A non-seekable source: a binary file object without seek, or an iterable of bytes."""

    def __init__(self, source: Any, size: Optional[int]) -> None:
        self.size = size
        self.seekable = False
        self._pending = b""
        self._done = False
        if hasattr(source, "read"):
            self._reader: Optional[Callable[[int], Any]] = source.read
            self._iter: Optional[Iterator[bytes]] = None
        else:
            self._reader = None
            self._iter = iter(source)

    def read(self, n: int) -> bytes:
        if self._reader is not None:
            out = bytearray()
            while len(out) < n:
                data = self._reader(n - len(out))
                if not data:
                    break
                out += data
            return bytes(out)
        while len(self._pending) < n and not self._done:
            assert self._iter is not None
            try:
                piece = next(self._iter)
            except StopIteration:
                self._done = True
                break
            if piece:
                self._pending += bytes(piece)
        out_bytes, self._pending = self._pending[:n], self._pending[n:]
        return out_bytes


def open_source(source: Any, file_size_bytes: Optional[int] = None) -> SyncSource:
    if isinstance(source, (bytes, bytearray, memoryview)):
        return _BytesSource(source)
    if isinstance(source, (str, os.PathLike)):
        return _FileSource(path=os.fsdecode(os.fspath(source)))
    if hasattr(source, "read"):
        seekable = getattr(source, "seekable", None)
        if callable(seekable) and seekable():
            return _FileSource(fileobj=source)
        return _StreamSource(source, file_size_bytes)
    if isinstance(source, Iterable):
        return _StreamSource(source, file_size_bytes)
    raise TypeError(
        "file must be a path, bytes, a binary file object or an iterable of bytes "
        f"(got {type(source).__name__})"
    )


class AsyncSource:
    """Async view of a source; file reads run in a worker thread."""

    def __init__(
        self,
        sync: Optional[SyncSource] = None,
        aiter: Optional[AsyncIterable[bytes]] = None,
        size: Optional[int] = None,
    ) -> None:
        self._sync = sync
        self._aiter: Optional[AsyncIterator[bytes]] = (
            aiter.__aiter__() if aiter is not None else None
        )
        self._pending = b""
        self._done = False
        if sync is not None:
            self.size: Optional[int] = sync.size
            self.seekable = sync.seekable
        else:
            self.size = size
            self.seekable = False

    async def iter_range(self, start: int, end: int) -> AsyncIterator[bytes]:
        sync = self._sync
        assert sync is not None
        if isinstance(sync, _FileSource):
            pos = start
            while pos < end:
                data = await asyncio.to_thread(sync.read_at, pos, min(STREAM_PIECE, end - pos))
                if not data:
                    raise UploadError(
                        f"The file ended at byte {pos}, before its size of {sync.size}"
                    )
                pos += len(data)
                yield data
        else:
            for piece in sync.iter_range(start, end):
                yield piece

    async def read(self, n: int) -> bytes:
        if self._sync is not None:
            return await asyncio.to_thread(self._sync.read, n)
        while len(self._pending) < n and not self._done:
            assert self._aiter is not None
            try:
                piece = await self._aiter.__anext__()
            except StopAsyncIteration:
                self._done = True
                break
            if piece:
                self._pending += bytes(piece)
        out, self._pending = self._pending[:n], self._pending[n:]
        return out

    async def iter_all(self) -> AsyncIterator[bytes]:
        while True:
            data = await self.read(STREAM_PIECE)
            if not data:
                return
            yield data

    def close(self) -> None:
        if self._sync is not None:
            self._sync.close()


def open_async_source(source: Any, file_size_bytes: Optional[int] = None) -> AsyncSource:
    if isinstance(source, AsyncIterable) and not hasattr(source, "read"):
        return AsyncSource(aiter=source, size=file_size_bytes)
    return AsyncSource(sync=open_source(source, file_size_bytes))


# --------------------------------------------------------------------------------------
# Drivers


def _log_upload(action: HttpAction, status: Any) -> None:
    if logger.isEnabledFor(logging.DEBUG):
        # The query string of a signed URL is a credential: never log it.
        logger.debug("upload %s %s -> %s", action.method, action.url.split("?", 1)[0], status)


def _prepare(action: HttpAction, content: Any) -> httpx.Request:
    """The storage request carries exactly the signed headers the API returned plus the
    protocol headers (``Content-Length`` / ``Content-Range`` / ``x-goog-resumable``) and the user
    agent. It is built directly, not with ``http.build_request``, so the http client's default
    headers, cookies and auth (an API key in ``http_client`` headers, say) never reach GCS."""
    headers = dict(action.headers)
    headers["User-Agent"] = USER_AGENT
    return httpx.Request(
        action.method,
        action.url,
        headers=headers,
        content=content,
        extensions={"timeout": httpx.Timeout(UPLOAD_TIMEOUT).as_dict()},
    )


class _Counter:
    def __init__(self) -> None:
        self.sent = 0


def run_plan_sync(
    plan: Plan,
    source: SyncSource,
    http: httpx.Client,
    *,
    sleep: Callable[[float], Any],
    on_progress: Optional[ProgressCallback],
) -> None:
    result: Any = None
    try:
        action = next(plan)
        while True:
            if isinstance(action, HttpAction):
                result = _send_sync(http, action, source)
            elif isinstance(action, SleepAction):
                sleep(action.seconds)
                result = None
            elif isinstance(action, ReadAction):
                result = source.read(action.size)
            else:
                if on_progress is not None:
                    on_progress(action.sent, action.total)
                result = None
            action = plan.send(result)
    except StopIteration:
        return


def _send_sync(
    http: httpx.Client, action: HttpAction, source: SyncSource
) -> Union[HttpOutcome, BaseException]:
    counter = _Counter()
    body = action.body
    content: Any
    if body is None:
        content = b""
    elif isinstance(body, bytes):
        content = body
    elif isinstance(body, _StreamAll):

        def counted() -> Iterator[bytes]:
            for piece in source.iter_all():
                counter.sent += len(piece)
                yield piece

        content = counted()
    else:
        start, end = body
        content = source.iter_range(start, end) if end > start else b""
    request = _prepare(action, content)
    try:
        response = http.send(request, auth=None)
        try:
            response.read()
        finally:
            response.close()
    except httpx.TransportError as exc:
        _log_upload(action, f"error {exc!r}")
        return exc
    _log_upload(action, response.status_code)
    return HttpOutcome(response.status_code, response.headers, counter.sent)


async def run_plan_async(
    plan: Plan,
    source: AsyncSource,
    http: httpx.AsyncClient,
    *,
    sleep: Callable[[float], Awaitable[Any]],
    on_progress: Optional[ProgressCallback],
) -> None:
    result: Any = None
    try:
        action = next(plan)
        while True:
            if isinstance(action, HttpAction):
                result = await _send_async(http, action, source)
            elif isinstance(action, SleepAction):
                await sleep(action.seconds)
                result = None
            elif isinstance(action, ReadAction):
                result = await source.read(action.size)
            else:
                if on_progress is not None:
                    ret = on_progress(action.sent, action.total)
                    if inspect.isawaitable(ret):
                        await ret
                result = None
            action = plan.send(result)
    except StopIteration:
        return


async def _send_async(
    http: httpx.AsyncClient, action: HttpAction, source: AsyncSource
) -> Union[HttpOutcome, BaseException]:
    counter = _Counter()
    body = action.body
    content: Any
    if body is None:
        content = b""
    elif isinstance(body, bytes):
        content = body
    elif isinstance(body, _StreamAll):

        async def counted() -> AsyncIterator[bytes]:
            async for piece in source.iter_all():
                counter.sent += len(piece)
                yield piece

        content = counted()
    else:
        start, end = body
        content = source.iter_range(start, end) if end > start else b""
    request = _prepare(action, content)
    try:
        response = await http.send(request, auth=None)
        try:
            await response.aread()
        finally:
            await response.aclose()
    except httpx.TransportError as exc:
        _log_upload(action, f"error {exc!r}")
        return exc
    _log_upload(action, response.status_code)
    return HttpOutcome(response.status_code, response.headers, counter.sent)
