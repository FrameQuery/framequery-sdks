/**
 * FrameQuery quickstart.
 *
 *   npm install framequery
 *   export FRAMEQUERY_API_KEY=YOUR_API_KEY
 *   npx tsx examples/quickstart.ts interview.mp4          # or an https:// URL
 */

import FrameQuery, { type Job, JobFailedError } from "framequery";

function showProgress(job: Job): void {
  const eta = job.estimatedCompletionTimeSeconds;
  console.log(`  ${job.state}${eta ? ` (about ${eta} s left)` : ""}`);
}

async function main(source: string): Promise<void> {
  const fq = new FrameQuery(); // reads FRAMEQUERY_API_KEY

  // Free and keyless: what will this cost? (1 hour, all stages)
  const estimate = await fq.pricing.estimate(3600);
  console.log(`One hour of footage costs $${estimate.usd.toFixed(2)}`);

  let result: Awaited<ReturnType<FrameQuery["process"]>>;
  try {
    result = await fq.process(source, {
      metadata: { example: "quickstart" },
      onProgress: showProgress,
      onUploadProgress: (sent, total) => console.log(`  uploaded ${sent}/${total ?? "?"} bytes`),
    });
  } catch (err) {
    if (err instanceof JobFailedError) {
      console.error(`Job ${err.job.jobId} failed: ${err.code} at ${err.stage}`);
      process.exit(1);
    }
    throw err;
  }

  console.log(`Job ${result.job.jobId}: ${result.job.state}`);
  if (result.transcript) {
    for (const seg of result.transcript.segments) {
      console.log(`  [${seg.startTime.toFixed(2)}-${seg.endTime.toFixed(2)}] ${seg.speaker}: ${seg.text}`);
    }
    // Server-rendered subtitles, identical in every SDK:
    const srt = await fq.jobs.transcript(result.job.jobId, { format: "srt" });
    console.log(srt.slice(0, 200));
  }
  for (const scene of result.scenes ?? []) {
    console.log(`  scene ${scene.index} @ ${scene.startTime.toFixed(1)}s: ${scene.description}`);
  }

  const { api } = await fq.quota.get();
  console.log(`Credits left: ${api.availableCents} cents`);
}

main(process.argv[2] ?? "https://cdn.example.com/keynote.mp4").catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
