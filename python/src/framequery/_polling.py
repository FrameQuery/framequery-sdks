"""Polling interval for ``jobs.wait()`` (DESIGN.md section 8)."""

from __future__ import annotations

from typing import Optional

from ._constants import POLL_GROWTH, POLL_INITIAL, POLL_MAX, POLL_MIN
from ._models import Job


def next_poll_interval(job: Job, poll_interval: Optional[float], sleeps_so_far: int) -> float:
    """Seconds before the next poll, before clamping to the deadline.

    * ``poll_interval`` when given (fixed);
    * else ``clamp(eta / 3, 2, 30)`` when the job reports ``estimatedCompletionTimeSeconds``;
    * else ``min(30, 2 * 1.5**k)`` for the k-th sleep.
    """
    if poll_interval is not None:
        return max(0.0, float(poll_interval))
    eta = job.estimated_completion_time_seconds
    if eta is not None and eta > 0:
        return min(POLL_MAX, max(POLL_MIN, eta / 3))
    return float(min(POLL_MAX, POLL_INITIAL * POLL_GROWTH**sleeps_so_far))
