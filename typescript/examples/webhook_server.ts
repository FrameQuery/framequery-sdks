/**
 * Receive FrameQuery webhooks with only node:http.
 *
 *   export FRAMEQUERY_WEBHOOK_SECRET=whsec_...
 *   npx tsx examples/webhook_server.ts   # listens on :8000
 *
 * Point a job's `callbackUrl` (public HTTPS) at this server, or send a test event with
 * `fq.webhooks.sendTest("https://your-host/webhooks")`.
 */

import { createServer } from "node:http";

import { unwrapWebhook, WebhookVerificationError } from "framequery";

const seenEventIds = new Set<string>(); // use a database in production

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks); // the raw bytes: re-serialised JSON never verifies
  let event: Awaited<ReturnType<typeof unwrapWebhook>>;
  try {
    event = await unwrapWebhook(body, req.headers); // secret from FRAMEQUERY_WEBHOOK_SECRET
  } catch (err) {
    if (!(err instanceof WebhookVerificationError)) throw err;
    res.writeHead(400).end(err.reason);
    return;
  }
  res.writeHead(204).end(); // acknowledge fast (within 10 s), then do the work
  if (seenEventIds.has(event.id)) return; // retries of one event share webhook-id
  seenEventIds.add(event.id);
  const job = event.data;
  console.log(`${event.type}: job ${job.jobId} is ${job.state} (metadata ${JSON.stringify(job.metadata)})`);
}).listen(8000);
