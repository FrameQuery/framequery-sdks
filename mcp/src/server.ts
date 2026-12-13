/** The MCP server: nine tools over the FrameQuery TypeScript SDK. */

import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  type CallToolResult,
  RootsListChangedNotificationSchema,
  type ServerNotification,
  type ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { FrameQuery, type Job, type Logger, UploadError, WaitTimeoutError } from "framequery";
import type * as z from "zod";

import { type Config, loadConfig } from "./config.js";
import { DOCS, errorResult, KEYS_URL, missingKeyError, ToolError } from "./errors.js";
import { type AllowedDirs, checkFormat, isFilesystemRoot, realDirs, resolveLocalFile } from "./files.js";
import { clock, usd } from "./format.js";
import {
  compactLine,
  inRange,
  jsonLine,
  type Line,
  pageByChars,
  pageByCount,
  parseCaptions,
  parseCursor,
  pickScene,
  sceneLine,
  transcriptLines,
  type Unit,
} from "./paging.js";
import {
  balanceOutput,
  emptyInput,
  estimateCostInput,
  estimateOutput,
  getScenesInput,
  getTranscriptInput,
  jobIdInput,
  jobListOutput,
  jobSummaryOutput,
  listJobsInput,
  processVideoInput,
  scenesPageOutput,
  transcriptPageOutput,
  waitForJobInput,
} from "./schemas.js";
import { canonicalMetadata, idempotencyKey, Session } from "./session.js";
import { requiredStages, summarize, summaryLine, type UploadState } from "./summary.js";
import { VERSION } from "./version.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface ServerOptions {
  /** Default: `loadConfig()` (the environment). */
  config?: Config;
  /** A ready client (tests); default: one built from `config`. */
  client?: FrameQuery;
  /** `fetch` for the built client (tests, proxies). */
  fetch?: typeof fetch;
  /** First interval of the background limit check on new jobs, in ms; 0 disables it. Default 10 000. */
  watchIntervalMs?: number;
  /** Diagnostics (default: stderr; stdout carries JSON-RPC). */
  log?: (message: string) => void;
}

export interface FrameQueryMcpServer {
  server: McpServer;
  client: FrameQuery;
  config: Config;
  session: Session;
  close(): Promise<void>;
}

/** Jobs of one file whose upload expired that process_video steps over before giving up. */
const MAX_EXPIRED_REPLAYS = 5;

/** Per API request; uploads have their own (longer) timeout in the SDK. */
const API_TIMEOUT_MS = 20_000;
const WAIT_GRACE_MS = 8_000;

export const INSTRUCTIONS = [
  "FrameQuery turns video and audio into timestamped scenes (captions, objects, shot types) and speaker-labelled transcripts.",
  "Workflow: process_video (returns at once) -> wait_for_job until done is true (each call waits at most 50 s) -> get_transcript / get_scenes (paged).",
  "Processing is billed per footage-second ($1.50 per hour for scenes + transcript); use estimate_cost before long videos and get_balance for API credits.",
  "Every job result has a `next` field saying what to do next.",
].join(" ");

const stderrLogger: Logger = {
  debug: (m, ...a) => console.error(m, ...a),
  info: (m, ...a) => console.error(m, ...a),
  warn: (m, ...a) => console.error(m, ...a),
  error: (m, ...a) => console.error(m, ...a),
};

class StopWaiting extends Error {}

function ok(structured: object, text: string): CallToolResult {
  return { structuredContent: structured as Record<string, unknown>, content: [{ type: "text", text }] };
}

export function createFrameQueryMcpServer(options: ServerOptions = {}): FrameQueryMcpServer {
  const config = options.config ?? loadConfig();
  const log = options.log ?? ((m: string) => process.stderr.write(`[framequery-mcp] ${m}\n`));
  const client =
    options.client ??
    new FrameQuery({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      fetch: options.fetch,
      timeout: API_TIMEOUT_MS,
      maxRetries: 2,
      logger: stderrLogger,
    });
  const session = new Session({ client, config, watchIntervalMs: options.watchIntervalMs ?? 10_000, log });
  const server = new McpServer(
    { name: "framequery", title: "FrameQuery", version: VERSION },
    { instructions: INSTRUCTIONS },
  );

  // -------------------------------------------------------------------------------------
  // Helpers

  const requireKey = () => {
    if (!config.apiKey) throw missingKeyError();
  };

  const run =
    <A>(fn: (args: A, extra: Extra) => Promise<CallToolResult>) =>
    async (args: A, extra: Extra): Promise<CallToolResult> => {
      try {
        if (config.problems.length) {
          throw new ToolError(
            "CONFIG_INVALID",
            `Invalid configuration: ${config.problems.join(" ")}`,
            "Fix these variables in the env of this MCP server, then restart the client.",
            DOCS.configuration,
          );
        }
        return await fn(args, extra);
      } catch (e) {
        return errorResult(e);
      }
    };

  const jobResult = (job: Job, prefix?: string): CallToolResult => {
    const t = session.get(job.jobId);
    const s = summarize(t?.job ?? job, {
      upload: t?.upload ?? null,
      estimatedCostCents: t?.estimateCents ?? null,
      notice: t?.notice ?? null,
    });
    return ok(s, prefix ? `${prefix} ${summaryLine(s)}` : summaryLine(s));
  };

  const refresh = async (jobId: string): Promise<Job> => {
    const job = await client.jobs.get(jobId);
    await session.observe(job);
    return session.get(jobId)?.job ?? job;
  };

  const sessionLimits = () => ({
    estimatedSpendCents: session.spentCents(),
    maxSpendCents: config.maxSpendCents,
    activeJobs: session.activeCount(),
    maxActiveJobs: config.maxActiveJobs,
    maxJobMinutes: config.maxJobMinutes,
  });

  // Upload allowlist: FRAMEQUERY_ALLOWED_DIRS, else the client's roots, else the working directory.
  let roots: string[] | null = null;
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    roots = null;
  });
  const allowedDirs = async (): Promise<AllowedDirs> => {
    if (config.allowedDirs) {
      return {
        dirs: await realDirs(config.allowedDirs, config.cwd),
        source: "FRAMEQUERY_ALLOWED_DIRS",
        configured: config.allowedDirs,
      };
    }
    if (server.server.getClientCapabilities()?.roots) {
      let current = roots;
      if (current === null) {
        try {
          const res = await server.server.listRoots(undefined, { timeout: 5_000 });
          current = res.roots.filter((r) => /^file:/i.test(r.uri)).map((r) => fileURLToPath(r.uri));
          roots = current; // cached until the client says the roots changed
        } catch {
          current = []; // not cached: ask again next time
        }
      }
      if (current.length) {
        const dirs = await realDirs(current, config.cwd);
        if (dirs.length) return { dirs, source: "client roots", configured: current };
      }
    }
    const configured = [config.cwd];
    if (isFilesystemRoot(config.cwd)) return { dirs: [], source: "working directory", configured };
    return { dirs: await realDirs(configured, config.cwd), source: "working directory", configured };
  };

  // -------------------------------------------------------------------------------------
  // process_video

  if (!config.readOnly) {
    server.registerTool(
      "process_video",
      {
        title: "Process a video",
        description:
          "Submit a video or audio file to FrameQuery for scene detection with captions (vision) and a speaker-labelled transcript. " +
          "`source` is an https link to the file or a Google Drive or Dropbox share link (FrameQuery fetches it), or an absolute local path (uploaded from this machine in the background; it must be inside the allowed directories). " +
          "Returns the job at once and never waits for processing: call wait_for_job until done is true, then get_transcript / get_scenes. " +
          "BILLABLE: $1.50 per footage-hour for mode=all on standard formats, billed per second with a 30 s minimum; single-stage modes cost less and camera RAW more. " +
          "Call estimate_cost first for long footage. Only stages that complete are charged. " +
          "Safe to retry: the same source and options return the same job (no double billing).",
        inputSchema: processVideoInput,
        outputSchema: jobSummaryOutput,
        annotations: {
          title: "Process a video",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      run(async ({ source, mode, metadata }: z.infer<typeof processVideoInput>) => {
        requireKey();
        const meta = metadata && Object.keys(metadata).length ? metadata : undefined;
        const src = source.trim();

        if (/^https?:\/\//i.test(src)) {
          try {
            new URL(src);
          } catch {
            throw new ToolError("SOURCE_INVALID", `"${src}" is not a valid URL`, "Pass a full public https URL.");
          }
          const key = idempotencyKey(["url", src, mode, canonicalMetadata(meta)]);
          const known = session.getByKey(key);
          if (known) return jobResult(await refresh(known.jobId), "Already submitted (same URL and options):");
          await session.checkLimits();
          const job = await client.jobs.createFromUrl(src, {
            processingMode: mode,
            metadata: meta,
            idempotencyKey: key,
          });
          const t = session.track(job, key);
          await session.observe(job);
          session.watch(t);
          return jobResult(job, "Submitted.");
        }

        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src) && !/^file:/i.test(src)) {
          throw new ToolError(
            "SOURCE_INVALID",
            `Unsupported source "${src}"`,
            "Pass a public https URL or the absolute path of a local file (for cloud storage, use a signed https URL).",
          );
        }
        const file = await resolveLocalFile(src, await allowedDirs());
        const formats = await session.getFormats();
        if (formats) checkFormat(file, formats);
        const sourceKey = idempotencyKey(["file", file.path, file.size, file.mtimeMs, mode, canonicalMetadata(meta)]);
        const known = session.getByKey(sourceKey);
        const uploadDead = (job: Job) => job.state === "awaiting_upload" || job.state === "expired";
        if (known) {
          const job = await refresh(known.jobId);
          if (known.upload?.state !== "failed" || !uploadDead(job)) {
            return jobResult(job, "Already submitted (same file and options):");
          }
        } else {
          await session.checkLimits();
        }
        // A replayed create whose upload URLs expired (an upload that failed over an hour ago, or
        // before a restart) has no URL. Such a job can only expire, so submit the file again under
        // a key derived from it.
        let key = sourceKey;
        let job: Job;
        for (let attempt = 0; ; attempt++) {
          if (attempt === MAX_EXPIRED_REPLAYS) {
            throw new UploadError("The API returned no upload URL for this file.");
          }
          job = await client.jobs.createUpload({
            fileName: file.fileName,
            fileSizeBytes: file.size,
            processingMode: mode,
            metadata: meta,
            idempotencyKey: key,
          });
          if (job.upload) break;
          job = await client.jobs.get(job.jobId);
          if (!uploadDead(job)) {
            session.track(job, key, null, sourceKey);
            await session.observe(job);
            return jobResult(job, "Already submitted (same file and options):");
          }
          key = idempotencyKey([key, job.jobId]);
        }
        if (known && job.jobId === known.jobId) {
          session.startUpload(known);
          return jobResult(job, "Retrying the upload of the existing job:");
        }
        const t = session.track(job, key, { ...file, mode, metadata: meta }, sourceKey);
        if (job.state === "awaiting_upload") session.startUpload(t);
        await session.observe(job);
        session.watch(t);
        return jobResult(job, "Submitted.");
      }),
    );
  }

  // -------------------------------------------------------------------------------------
  // wait_for_job

  server.registerTool(
    "wait_for_job",
    {
      title: "Wait for a job",
      description:
        "Wait up to timeoutSeconds (at most 50) for a job to finish and return its state. " +
        "If it is still running when the time is up, returns the job with done=false: call wait_for_job again. " +
        "Sends progress notifications when the client asks for them. Free.",
      inputSchema: waitForJobInput,
      outputSchema: jobSummaryOutput,
      annotations: { title: "Wait for a job", readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ jobId, timeoutSeconds }: z.infer<typeof waitForJobInput>, extra) => {
      requireKey();
      const token = extra._meta?.progressToken;
      let last: Job | null = null;
      let lastProgress = -1;
      const onProgress = async (job: Job) => {
        last = job;
        const t = await session.observe(job);
        if (token !== undefined) {
          const p = progressOf(t?.job ?? job, t?.upload ?? null);
          if (p.progress > lastProgress) {
            lastProgress = p.progress;
            await extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken: token, progress: p.progress, total: p.total, message: p.message },
              })
              .catch(() => {});
          }
        }
        if (extra.signal.aborted) throw new StopWaiting("cancelled by the client");
        if (t?.job.isTerminal) throw new StopWaiting("finished"); // e.g. cancelled by a limit
        if (t?.upload?.state === "failed" && job.state === "awaiting_upload") throw new StopWaiting("upload failed");
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StopWaiting("deadline")), timeoutSeconds * 1000 + WAIT_GRACE_MS);
        timer.unref?.();
      });
      let job: Job;
      try {
        job = await Promise.race([client.jobs.wait(jobId, { timeout: timeoutSeconds * 1000, onProgress }), deadline]);
      } catch (e) {
        if (e instanceof WaitTimeoutError) job = e.job;
        else if (e instanceof StopWaiting && last) job = last;
        else if (e instanceof StopWaiting) {
          throw new ToolError(
            "TIMEOUT",
            `The FrameQuery API did not answer within ${timeoutSeconds} s`,
            "Check the network (and FRAMEQUERY_BASE_URL), then call wait_for_job again.",
          );
        } else throw e;
      } finally {
        clearTimeout(timer);
      }
      return jobResult(job);
    }),
  );

  // -------------------------------------------------------------------------------------
  // get_job

  server.registerTool(
    "get_job",
    {
      title: "Get a job",
      description:
        "Current state of a job: per-stage status, error, duration and cost. Never includes results (use get_transcript / get_scenes). Free.",
      inputSchema: jobIdInput,
      outputSchema: jobSummaryOutput,
      annotations: { title: "Get a job", readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ jobId }: z.infer<typeof jobIdInput>) => {
      requireKey();
      return jobResult(await refresh(jobId));
    }),
  );

  // -------------------------------------------------------------------------------------
  // get_transcript

  server.registerTool(
    "get_transcript",
    {
      title: "Read a transcript",
      description:
        "Read a job's transcript one page at a time. format=text (default) gives compact '[mm:ss.s] Speaker: text' lines, " +
        "about 24,000 characters per page (a 1-hour transcript is about 3 pages): pass nextCursor to continue, or startSeconds/endSeconds for a time range. " +
        "format=json gives segment objects; srt / vtt give caption files, paged by cue. " +
        "Multi-track jobs merge their tracks by time unless `track` is set (srt/vtt need it). Free.",
      inputSchema: getTranscriptInput,
      outputSchema: transcriptPageOutput,
      annotations: { title: "Read a transcript", readOnlyHint: true, openWorldHint: false },
    },
    run(
      async ({
        jobId,
        format,
        startSeconds,
        endSeconds,
        maxChars,
        cursor,
        track,
      }: z.infer<typeof getTranscriptInput>) => {
        requireKey();
        checkRange(startSeconds, endSeconds);
        const range = { startSeconds, endSeconds };
        let content: string;
        let language = "";
        let speakers: string[] = [];
        let items: Unit[];
        let total: number;
        let nextCursor: string | null;

        if (format === "text" || format === "json") {
          const from = parseCursor(cursor, "seg", "get_transcript");
          const transcript = await session.cached(`${jobId}|transcript|json|${track ?? ""}`, () =>
            client.jobs.transcript(jobId, track === undefined ? {} : { track }),
          );
          const t = transcriptLines(transcript);
          language = t.language;
          speakers = t.speakers;
          const units = t.lines.map((l) => ({
            start: l.start,
            end: l.end,
            line: l,
            text: format === "text" ? compactLine(l) : jsonLine(l),
          }));
          const page =
            format === "text"
              ? pageByChars(units, from, range, maxChars, "\n")
              : pageByChars(units, from, range, maxChars, ",", 2, cutJson);
          items = page.items;
          total = units.filter((u) => inRange(u, range)).length;
          content = format === "text" ? items.map((u) => u.text).join("\n") : `[${items.map((u) => u.text).join(",")}]`;
          nextCursor = page.next === null ? null : `seg:${page.next}`;
        } else {
          const from = parseCursor(cursor, "cue", "get_transcript");
          const doc = await session.cached(`${jobId}|transcript|${format}|${track ?? ""}`, () =>
            client.jobs.transcript(jobId, track === undefined ? { format } : { format, track }),
          );
          const { header, cues } = parseCaptions(doc);
          const head = format === "vtt" ? (header ?? "WEBVTT") : null;
          const page = pageByChars(cues, from, range, maxChars, "\n\n", head ? head.length + 2 : 0);
          items = page.items;
          total = cues.filter((c) => inRange(c, range)).length;
          content = `${[...(head ? [head] : []), ...items.map((c) => c.text)].join("\n\n")}\n`;
          nextCursor = page.next === null ? null : `cue:${page.next}`;
        }

        const first = items[0];
        const lastItem = items[items.length - 1];
        const structured = {
          jobId,
          format,
          track: track ?? null,
          language,
          speakers,
          content,
          items: items.length,
          totalItems: total,
          fromSeconds: first ? first.start : null,
          toSeconds: lastItem ? lastItem.end : null,
          nextCursor,
          truncated: nextCursor !== null,
        };
        const unit = format === "srt" || format === "vtt" ? "cues" : "segments";
        const span = first && lastItem ? ` (${clock(first.start)}-${clock(lastItem.end)})` : "";
        const more = nextCursor ? ` More: call get_transcript with cursor "${nextCursor}".` : " End of transcript.";
        const header =
          total === 0
            ? `Transcript of job ${jobId}: no ${unit}${startSeconds !== undefined || endSeconds !== undefined ? " in that time range" : " (no speech)"}.`
            : `Transcript of job ${jobId}: ${items.length} of ${total} ${unit}${span}.${more}`;
        return ok(structured, total === 0 ? header : `${header}\n\n${content}`);
      },
    ),
  );

  // -------------------------------------------------------------------------------------
  // get_scenes

  server.registerTool(
    "get_scenes",
    {
      title: "Read scenes",
      description:
        "Read a job's detected scenes (time range plus caption and labels), 60 per page by default: pass nextCursor to continue, " +
        "or startSeconds/endSeconds for a time range. `fields` picks what each scene carries (default description, objects, shotType). Free.",
      inputSchema: getScenesInput,
      outputSchema: scenesPageOutput,
      annotations: { title: "Read scenes", readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ jobId, startSeconds, endSeconds, limit, cursor, fields }: z.infer<typeof getScenesInput>) => {
      requireKey();
      checkRange(startSeconds, endSeconds);
      const range = { startSeconds, endSeconds };
      const from = parseCursor(cursor, "scene", "get_scenes");
      const scenes = await session.cached(`${jobId}|scenes`, () => client.jobs.scenes(jobId));
      const timed = scenes.map((s) => ({ start: s.startTime, end: s.endTime, scene: s }));
      const page = pageByCount(timed, from, range, limit);
      const picked = [...new Set(fields)];
      const out = page.items.map((x) => pickScene(x.scene, picked));
      const total = timed.filter((x) => inRange(x, range)).length;
      const nextCursor = page.next === null ? null : `scene:${page.next}`;
      const more = nextCursor ? ` More: call get_scenes with cursor "${nextCursor}".` : "";
      const header =
        total === 0
          ? `Job ${jobId}: no scenes${startSeconds !== undefined || endSeconds !== undefined ? " in that time range" : ""}.`
          : `Scenes of job ${jobId}: ${out.length} of ${total}.${more}`;
      return ok(
        { jobId, totalScenes: total, scenes: out, nextCursor },
        out.length ? `${header}\n${out.map(sceneLine).join("\n")}` : header,
      );
    }),
  );

  // -------------------------------------------------------------------------------------
  // list_jobs

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description: "Recent jobs on this account, newest first, optionally filtered by state. Free.",
      inputSchema: listJobsInput,
      outputSchema: jobListOutput,
      annotations: { title: "List jobs", readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ state, limit, cursor }: z.infer<typeof listJobsInput>) => {
      requireKey();
      const page = await client.jobs.list({ state, limit, cursor });
      const jobs = page.data.map((j) => ({
        jobId: j.jobId,
        state: j.state || "unknown",
        done: j.isTerminal,
        fileName: j.originalFilename,
        processingMode: j.processingMode || "all",
        durationSeconds: j.durationSeconds,
        createdAt: j.createdAt,
        errorCode: j.error?.code ?? null,
        metadata: j.metadata,
      }));
      const nextCursor = page.hasMore ? page.nextCursor : null;
      const lines = jobs.map(
        (j) =>
          `${j.jobId}  ${j.state}${j.errorCode ? ` (${j.errorCode})` : ""}  ${j.fileName ?? "-"}${
            j.durationSeconds !== null ? `  ${clock(j.durationSeconds)}` : ""
          }  ${j.createdAt ?? ""}`,
      );
      const head = jobs.length
        ? `${jobs.length} job${jobs.length === 1 ? "" : "s"}${state ? ` in state ${state}` : ""}, newest first.${
            nextCursor ? ` More: call list_jobs with cursor "${nextCursor}".` : ""
          }`
        : `No jobs${state ? ` in state ${state}` : ""}.`;
      return ok(
        { jobs, hasMore: nextCursor !== null, nextCursor },
        jobs.length ? `${head}\n${lines.join("\n")}` : head,
      );
    }),
  );

  // -------------------------------------------------------------------------------------
  // get_balance

  server.registerTool(
    "get_balance",
    {
      title: "Credit balance",
      description:
        "API credits available, held by running jobs, pay-as-you-go status and this month's usage, plus this MCP server's own spend and concurrency limits. Free.",
      inputSchema: emptyInput,
      outputSchema: balanceOutput,
      annotations: { title: "Credit balance", readOnlyHint: true, openWorldHint: false },
    },
    run(async () => {
      requireKey();
      const { api } = await client.quota.get();
      const limits = sessionLimits();
      const structured = {
        available: api.available,
        availableCents: api.availableCents,
        balanceCents: api.balanceCents,
        heldCents: api.heldCents,
        payAsYouGo: api.payAsYouGo,
        monthUsageHours: api.monthUsageSeconds === null ? null : Math.round(api.monthUsageSeconds / 360) / 10,
        tier: api.tier,
        topUpUrl: KEYS_URL,
        session: limits,
      };
      const parts: string[] = [];
      if (!api.available) parts.push("API credits could not be read right now; try again shortly.");
      else {
        if (api.availableCents !== null) {
          let line = `Available ${usd(api.availableCents)}`;
          if (api.balanceCents !== null) {
            const held = api.heldCents ? `, ${usd(api.heldCents)} held by running jobs` : "";
            line += ` (balance ${usd(api.balanceCents)}${held})`;
          }
          parts.push(`${line}.`);
        }
        if (api.payAsYouGo) parts.push("Pay-as-you-go is on.");
        if (structured.monthUsageHours !== null) parts.push(`This month: ${structured.monthUsageHours} h processed.`);
      }
      parts.push(
        `This server: ${usd(limits.estimatedSpendCents)} of its ${usd(limits.maxSpendCents)} spend limit used, ${limits.activeJobs} of ${limits.maxActiveJobs} active jobs. Top up API credits at ${KEYS_URL}.`,
      );
      return ok(structured, parts.join(" "));
    }),
  );

  // -------------------------------------------------------------------------------------
  // estimate_cost

  server.registerTool(
    "estimate_cost",
    {
      title: "Estimate cost",
      description:
        "Exact price of processing footage of a given duration, before submitting it (list price; volume rates apply automatically past the monthly threshold). " +
        "Also says whether this server's spend and duration limits allow it. Works without an API key. Free.",
      inputSchema: estimateCostInput,
      outputSchema: estimateOutput,
      annotations: { title: "Estimate cost", readOnlyHint: true, openWorldHint: false },
    },
    run(async ({ durationSeconds, mode, tier, audioTracks }: z.infer<typeof estimateCostInput>) => {
      const est = await client.pricing.estimate(durationSeconds, { processingMode: mode, tier, audioTracks });
      const limits = sessionLimits();
      const overDuration = durationSeconds > config.maxJobMinutes * 60;
      const overSpend = limits.estimatedSpendCents + est.cents > config.maxSpendCents;
      const structured = {
        cents: est.cents,
        usd: (est.cents / 100).toFixed(2),
        currency: est.currency || "USD",
        durationSeconds: est.durationSeconds ?? durationSeconds,
        billableSeconds: est.billableSeconds,
        mode: est.mode || mode,
        tier: est.tier || tier,
        audioTracks: est.audioTracks || audioTracks,
        withinLimits: !overDuration && !overSpend,
        session: limits,
      };
      const warn: string[] = [];
      if (overDuration) warn.push(`it is longer than FRAMEQUERY_MAX_JOB_MINUTES (${config.maxJobMinutes} min)`);
      if (overSpend) {
        warn.push(
          `it would take this server's total to ${usd(limits.estimatedSpendCents + est.cents)}, over FRAMEQUERY_MAX_SPEND_CENTS (${usd(config.maxSpendCents)})`,
        );
      }
      const text =
        `${usd(est.cents)} for ${clock(durationSeconds)} of footage (mode ${structured.mode}, ${structured.tier} tier, ` +
        `${structured.audioTracks} audio track${structured.audioTracks === 1 ? "" : "s"}, ${est.billableSeconds} billable seconds).` +
        (warn.length ? ` This server would refuse or cancel such a job: ${warn.join("; ")}.` : "");
      return ok(structured, text);
    }),
  );

  // -------------------------------------------------------------------------------------
  // cancel_job

  if (!config.readOnly) {
    server.registerTool(
      "cancel_job",
      {
        title: "Cancel a job",
        description:
          "Cancel a job that is awaiting upload, queued or processing. Stages that already completed stay charged and readable; nothing else is charged. Cannot be undone.",
        inputSchema: jobIdInput,
        outputSchema: jobSummaryOutput,
        annotations: {
          title: "Cancel a job",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      run(async ({ jobId }: z.infer<typeof jobIdInput>) => {
        requireKey();
        const job = await client.jobs.cancel(jobId);
        await session.observe(job);
        return jobResult(job);
      }),
    );
  }

  return {
    server,
    client,
    config,
    session,
    async close() {
      session.close();
      await server.close();
    },
  };
}

function checkRange(start: number | undefined, end: number | undefined): void {
  if (start !== undefined && end !== undefined && end <= start) {
    throw new ToolError(
      "INVALID_RANGE",
      `endSeconds (${end}) must be greater than startSeconds (${start})`,
      "Pass a time range with endSeconds after startSeconds, or omit one of them.",
    );
  }
}

/** Keeps a cut JSON segment valid JSON by shortening its text. */
function cutJson(u: Unit & { line: Line }, room: number): Unit & { line: Line } {
  const shell = jsonLine({ ...u.line, text: "" }).length;
  const keep = Math.max(0, room - shell - 1);
  return { ...u, text: jsonLine({ ...u.line, text: `${u.line.text.slice(0, keep)}…` }) };
}

/** MCP progress: completed (or skipped) required stages count 1, a running stage 0.5; uploads fill the first half step. */
function progressOf(job: Job, upload: UploadState | null): { progress: number; total: number; message: string } {
  const stages = requiredStages(job);
  const total = stages.length;
  if (job.isTerminal) return { progress: total, total, message: job.state };
  let progress = 0;
  const running: string[] = [];
  for (const s of stages) {
    const status = job.stages[s].status;
    if (status === "completed" || status === "skipped" || status === "failed") progress += 1;
    else if (status === "running") {
      progress += 0.5;
      running.push(s);
    }
  }
  let message = running.length ? `${running.join(", ")} running` : job.state || "unknown";
  if (job.state === "awaiting_upload" && upload?.state === "uploading" && upload.totalBytes > 0) {
    const fraction = upload.bytesSent / upload.totalBytes;
    progress += 0.45 * fraction;
    message = `uploading ${Math.floor(fraction * 100)}%`;
  }
  return { progress: Math.round(progress * 1000) / 1000, total, message };
}
