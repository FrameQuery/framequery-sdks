"""Shared test helpers: fixture loading, a scripted HTTP transport, fake clocks."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import httpx
import pytest

CONFORMANCE_DIR = Path(__file__).resolve().parents[2] / "conformance"


def load(name: str) -> Dict[str, Any]:
    with open(CONFORMANCE_DIR / name, encoding="utf-8") as f:
        data: Dict[str, Any] = json.load(f)
    return data


class Script:
    """An httpx transport that serves canned responses in order and records every request.

    A response is ``{status, headers, body}`` (body = JSON value or text), or
    ``{"network_error": true}`` / ``{"timeout": true}``.
    """

    def __init__(self, responses: List[Dict[str, Any]]) -> None:
        self.responses = list(responses)
        self.requests: List[httpx.Request] = []
        self.bodies: List[bytes] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.bodies.append(request.content)
        if not self.responses:
            raise AssertionError(f"unexpected request: {request.method} {request.url}")
        r = self.responses.pop(0)
        if r.get("network_error"):
            raise httpx.ConnectError("connection refused", request=request)
        if r.get("timeout"):
            raise httpx.ReadTimeout("timed out", request=request)
        headers = dict(r.get("headers") or {})
        body = r.get("body")
        if body is None:
            content = b""
        elif isinstance(body, str):
            content = body.encode("utf-8")
        else:
            content = json.dumps(body).encode("utf-8")
            headers.setdefault("Content-Type", "application/json")
        return httpx.Response(int(r["status"]), headers=headers, content=content)

    def sync_client(self, **kwargs: Any) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handler), **kwargs)

    def async_client(self, **kwargs: Any) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handler), **kwargs)

    def json_body(self, i: int) -> Optional[Any]:
        raw = self.bodies[i]
        return json.loads(raw) if raw else None


class FakeClock:
    """Starts at 0 and only advances inside ``sleep``."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: List[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds

    async def asleep(self, seconds: float) -> None:
        self.sleep(seconds)


def install_clock(client: Any, clock: FakeClock, is_async: bool) -> None:
    client._clock = clock.clock
    client._sleep = clock.asleep if is_async else clock.sleep


def run(value: Any) -> Any:
    """Await ``value`` if it is a coroutine (lets one test body drive both clients)."""
    if asyncio.iscoroutine(value):
        return asyncio.run(value)
    return value


def approx_equal(a: Any, b: Any) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(a, b, rel_tol=0, abs_tol=1e-9)
    return bool(a == b)


def assert_matches(actual: Any, expected: Any, path: str = "result") -> None:
    """``expected`` lists snake_case fields (nested) that ``actual`` must match.

    Dicts in ``actual`` (metadata, links, headers maps) are compared by key, never converted.
    """
    if isinstance(expected, dict):
        assert actual is not None, f"{path}: expected an object, got None"
        for key, value in expected.items():
            if isinstance(actual, dict):
                assert key in actual, f"{path}.{key}: missing (have {sorted(actual)})"
                sub = actual[key]
            else:
                assert hasattr(actual, key), f"{path}.{key}: no such attribute"
                sub = getattr(actual, key)
            assert_matches(sub, value, f"{path}.{key}")
    elif isinstance(expected, list):
        assert isinstance(actual, list), f"{path}: expected a list, got {type(actual).__name__}"
        assert len(actual) == len(expected), (
            f"{path}: {len(actual)} items, expected {len(expected)}"
        )
        for i, (a, e) in enumerate(zip(actual, expected)):
            assert_matches(a, e, f"{path}[{i}]")
    else:
        assert approx_equal(actual, expected), f"{path}: {actual!r} != {expected!r}"


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "FRAMEQUERY_API_KEY",
        "FRAMEQUERY_BASE_URL",
        "FRAMEQUERY_WEBHOOK_SECRET",
        "FRAMEQUERY_LOG",
    ):
        monkeypatch.delenv(name, raising=False)


Op = Callable[..., Any]
