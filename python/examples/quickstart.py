"""FrameQuery quickstart.

pip install framequery
export FRAMEQUERY_API_KEY=YOUR_API_KEY
python examples/quickstart.py interview.mp4          # or an https:// URL
"""

from __future__ import annotations

import sys

from framequery import FrameQuery, Job, JobFailedError


def show_progress(job: Job) -> None:
    eta = job.estimated_completion_time_seconds
    print(f"  {job.state}" + (f" (about {eta} s left)" if eta else ""))


def main(source: str) -> None:
    with FrameQuery() as fq:  # reads FRAMEQUERY_API_KEY
        # Free and keyless: what will this cost? (1 hour, all stages)
        estimate = fq.pricing.estimate(3600)
        print(f"One hour of footage costs ${estimate.usd:.2f}")

        try:
            result = fq.process(
                source,
                metadata={"example": "quickstart"},
                on_progress=show_progress,
                on_upload_progress=lambda sent, total: print(f"  uploaded {sent}/{total} bytes"),
            )
        except JobFailedError as err:
            print(f"Job {err.job.job_id} failed: {err.code} at {err.stage}")
            raise SystemExit(1) from err

        print(f"Job {result.job.job_id}: {result.job.state}")
        if result.transcript is not None:
            for seg in result.transcript.segments:
                print(f"  [{seg.start_time:7.2f}-{seg.end_time:7.2f}] {seg.speaker}: {seg.text}")
            # Server-rendered subtitles, identical in every SDK:
            srt = fq.jobs.transcript(result.job.job_id, format="srt")
            print(srt[:200])
        for scene in result.scenes or []:
            print(f"  scene {scene.index} @ {scene.start_time:.1f}s: {scene.description}")

        balance = fq.quota.get().api
        print(f"Credits left: {balance.available_cents} cents")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "https://cdn.example.com/keynote.mp4")
