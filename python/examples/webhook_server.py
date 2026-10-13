"""Receive FrameQuery webhooks with only the standard library.

    export FRAMEQUERY_WEBHOOK_SECRET=whsec_...
    python examples/webhook_server.py   # listens on :8000

Point a job's ``callback_url`` (public HTTPS) at this server, or send a test event with
``fq.webhooks.send_test("https://your-host/webhooks")``.
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer

from framequery import WebhookVerificationError, webhooks

seen_event_ids: set[str] = set()  # use a database in production


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))  # raw bytes
        try:
            event = webhooks.unwrap(body, self.headers)  # secret from FRAMEQUERY_WEBHOOK_SECRET
        except WebhookVerificationError as err:
            self.send_response(400)
            self.end_headers()
            self.wfile.write(err.reason.encode())
            return
        self.send_response(204)  # acknowledge fast (within 10 s), then do the work
        self.end_headers()
        if event.id in seen_event_ids:  # retries of one event share webhook-id
            return
        seen_event_ids.add(event.id)
        job = event.data
        print(f"{event.type}: job {job.job_id} is {job.state} (metadata {job.metadata})")


if __name__ == "__main__":
    HTTPServer(("", 8000), Handler).serve_forever()
