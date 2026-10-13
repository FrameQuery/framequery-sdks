"""Cursor pagination for ``GET /jobs`` (DESIGN.md section 10)."""

from __future__ import annotations

from typing import (
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Dict,
    Generator,
    Iterator,
    List,
    Optional,
)

from ._models import Job

__all__ = ["AsyncJobPage", "AsyncJobPager", "JobPage"]


def _parse_page(payload: Dict[str, Any]) -> tuple[List[Job], bool, Optional[str], Optional[str]]:
    data = payload.get("data")
    items = [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []
    has_more = payload.get("hasMore") is True
    cursor = payload.get("nextCursor")
    request_id = payload.get("requestId")
    return (
        [Job.from_dict(x) for x in items],
        has_more,
        cursor if isinstance(cursor, str) and cursor else None,
        request_id if isinstance(request_id, str) else None,
    )


class JobPage:
    """One page of ``jobs.list()``.

    ``page.data`` holds this page's jobs. Iterating the page walks **every** job across all
    pages, fetching the next page lazily::

        for job in fq.jobs.list(state="completed"):
            print(job.job_id)
    """

    data: List[Job]
    has_more: bool
    next_cursor: Optional[str]
    request_id: Optional[str]

    def __init__(self, payload: Dict[str, Any], fetch: Callable[[str], Dict[str, Any]]) -> None:
        self.data, self.has_more, self.next_cursor, self.request_id = _parse_page(payload)
        self._payload = payload
        self._fetch = fetch

    def has_next_page(self) -> bool:
        return self.has_more and self.next_cursor is not None

    def next_page(self) -> Optional[JobPage]:
        """The next page, or ``None`` on the last page."""
        if not self.has_next_page():
            return None
        assert self.next_cursor is not None
        return JobPage(self._fetch(self.next_cursor), self._fetch)

    def iter_pages(self) -> Iterator[JobPage]:
        """This page, then every following page."""
        page: Optional[JobPage] = self
        while page is not None:
            yield page
            page = page.next_page()

    def __iter__(self) -> Iterator[Job]:
        for page in self.iter_pages():
            yield from page.data

    def to_dict(self) -> Dict[str, Any]:
        return self._payload

    def __repr__(self) -> str:
        return (
            f"JobPage(data=[{len(self.data)} jobs], has_more={self.has_more}, "
            f"next_cursor={self.next_cursor!r})"
        )


class AsyncJobPage:
    """One page of ``AsyncFrameQuery.jobs.list()``. ``async for`` walks every job."""

    data: List[Job]
    has_more: bool
    next_cursor: Optional[str]
    request_id: Optional[str]

    def __init__(
        self, payload: Dict[str, Any], fetch: Callable[[str], Awaitable[Dict[str, Any]]]
    ) -> None:
        self.data, self.has_more, self.next_cursor, self.request_id = _parse_page(payload)
        self._payload = payload
        self._fetch = fetch

    def has_next_page(self) -> bool:
        return self.has_more and self.next_cursor is not None

    async def next_page(self) -> Optional[AsyncJobPage]:
        if not self.has_next_page():
            return None
        assert self.next_cursor is not None
        return AsyncJobPage(await self._fetch(self.next_cursor), self._fetch)

    async def iter_pages(self) -> AsyncIterator[AsyncJobPage]:
        page: Optional[AsyncJobPage] = self
        while page is not None:
            yield page
            page = await page.next_page()

    async def __aiter__(self) -> AsyncIterator[Job]:
        async for page in self.iter_pages():
            for job in page.data:
                yield job

    def to_dict(self) -> Dict[str, Any]:
        return self._payload

    def __repr__(self) -> str:
        return (
            f"AsyncJobPage(data=[{len(self.data)} jobs], has_more={self.has_more}, "
            f"next_cursor={self.next_cursor!r})"
        )


class AsyncJobPager:
    """What ``AsyncFrameQuery.jobs.list()`` returns.

    ``await fq.jobs.list()`` gives the first :class:`AsyncJobPage`;
    ``async for job in fq.jobs.list()`` walks every job of every page.
    """

    def __init__(
        self,
        first: Callable[[], Awaitable[Dict[str, Any]]],
        fetch: Callable[[str], Awaitable[Dict[str, Any]]],
    ) -> None:
        self._first = first
        self._fetch = fetch

    async def _page(self) -> AsyncJobPage:
        return AsyncJobPage(await self._first(), self._fetch)

    def __await__(self) -> Generator[Any, None, AsyncJobPage]:
        return self._page().__await__()

    async def __aiter__(self) -> AsyncIterator[Job]:
        page = await self._page()
        async for job in page:
            yield job

    async def iter_pages(self) -> AsyncIterator[AsyncJobPage]:
        page = await self._page()
        async for p in page.iter_pages():
            yield p
