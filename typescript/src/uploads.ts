/**
 * Direct-to-GCS uploads (DESIGN.md section 9): one streamed PUT for small files, a resumable
 * session in 16 MiB chunks for large ones. Files are never read whole into memory.
 *
 * Storage requests carry exactly the signed headers the API returned (`upload.headers`, which
 * include the `x-goog-if-generation-match: 0` precondition) plus `Content-Length`,
 * `Content-Range`, `x-goog-resumable` and the user agent. Never the API key, never the SDK's
 * default headers.
 */

import { UploadError } from "./errors.js";
import { backoffDelay } from "./retry.js";
import { importNodeModule, type Log, timeoutSignal } from "./runtime.js";

export const CHUNK_GRANULARITY = 256 * 1024;
export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
export const DEFAULT_RESUMABLE_THRESHOLD = 32 * 1024 * 1024;
export const UPLOAD_MAX_RETRIES = 5;
export const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What `jobs.create()` / `process()` accept: a file path (Node, Bun, Deno), a `file:` URL,
 * `Blob`/`File`, `ArrayBuffer`, `Uint8Array`/`Buffer`, a `ReadableStream<Uint8Array>`, or an
 * `AsyncIterable<Uint8Array>` such as a Node `Readable`.
 */
export type UploadSource =
  | string
  | URL
  | Blob
  | ArrayBuffer
  | ArrayBufferView
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>;

/** `(bytesSent, totalBytes)` after each chunk storage acknowledges; `totalBytes` is `null` until a stream ends. */
export type UploadProgressCallback = (bytesSent: number, totalBytes: number | null) => void | Promise<void>;

type Body = Blob | Uint8Array | ReadableStream<Uint8Array>;

export interface SeekableSource {
  seekable: true;
  size: number;
  /** Bytes `[start, end)`, as a body fetch can stream (a file-backed Blob where possible). */
  slice(start: number, end: number): Promise<Body>;
  close(): Promise<void>;
}

export interface StreamSource {
  seekable: false;
  size: number | null;
  /** Bytes handed out so far by `read()` and `rest()`. */
  readonly consumed: number;
  /** Up to `n` bytes; fewer only at the end of the stream (empty = EOF). */
  read(n: number): Promise<Uint8Array>;
  /** The rest of the stream as one body (single PUT). */
  rest(): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

export type Source = SeekableSource | StreamSource;

const encoder = new TextEncoder();

function blobSource(blob: Blob): SeekableSource {
  return {
    seekable: true,
    size: blob.size,
    // slice() without a content type: fetch must not add a Content-Type the API did not sign.
    slice: async (start, end) => blob.slice(start, end),
    close: async () => {},
  };
}

function bytesSource(bytes: Uint8Array): SeekableSource {
  return {
    seekable: true,
    size: bytes.byteLength,
    slice: async (start, end) => bytes.subarray(start, end),
    close: async () => {},
  };
}

interface FileHandleLike {
  read(buf: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

interface FsModule {
  promises: {
    stat(path: string): Promise<{ size: number }>;
    open(path: string, flags: string): Promise<FileHandleLike>;
  };
  openAsBlob?: (path: string) => Promise<Blob>;
}

async function pathSource(path: string): Promise<SeekableSource> {
  const fs = await importNodeModule<FsModule>("fs").catch(() => {
    throw new TypeError(
      "Uploading from a file path needs a runtime with node:fs (Node, Bun, Deno). " +
        "Pass a Blob, ArrayBuffer, Uint8Array or ReadableStream instead.",
    );
  });
  if (typeof fs.openAsBlob === "function") {
    // Node >= 19.8: a file-backed Blob; fetch streams its slices from disk.
    return blobSource(await fs.openAsBlob(path));
  }
  // Node 18: read each requested range (at most one chunk, or one <= 32 MiB file) into memory.
  const { size } = await fs.promises.stat(path);
  const handle = await fs.promises.open(path, "r");
  return {
    seekable: true,
    size,
    async slice(start, end) {
      const buf = new Uint8Array(end - start);
      let filled = 0;
      while (filled < buf.length) {
        const { bytesRead } = await handle.read(buf, filled, buf.length - filled, start + filled);
        if (bytesRead === 0) {
          throw new UploadError(`The file ended at byte ${start + filled}, before its size of ${size}`);
        }
        filled += bytesRead;
      }
      return buf;
    },
    close: () => handle.close(),
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function streamSource(iterable: AsyncIterable<Uint8Array | string>, size: number | null): StreamSource {
  const iterator = iterable[Symbol.asyncIterator]();
  // Pieces as the producer yielded them (no copying until a chunk is assembled).
  const queue: Uint8Array[] = [];
  let queued = 0;
  let done = false;
  let consumed = 0;

  async function pull(): Promise<boolean> {
    if (done) return false;
    const next = await iterator.next();
    if (next.done) {
      done = true;
      return false;
    }
    const piece = typeof next.value === "string" ? encoder.encode(next.value) : next.value;
    if (piece.byteLength) {
      queue.push(piece);
      queued += piece.byteLength;
    }
    return true;
  }

  /** Remove and return the first `n` queued bytes (or all of them). */
  function take(n: number): Uint8Array {
    n = Math.min(n, queued);
    let out: Uint8Array;
    const first = queue[0];
    if (first !== undefined && first.byteLength >= n) {
      out = first.subarray(0, n);
      if (first.byteLength === n) queue.shift();
      else queue[0] = first.subarray(n);
    } else {
      out = new Uint8Array(n);
      let filled = 0;
      while (filled < n) {
        const piece = queue[0] as Uint8Array;
        const used = Math.min(piece.byteLength, n - filled);
        out.set(piece.subarray(0, used), filled);
        filled += used;
        if (used === piece.byteLength) queue.shift();
        else queue[0] = piece.subarray(used);
      }
    }
    queued -= n;
    consumed += n;
    return out;
  }

  return {
    seekable: false,
    size,
    get consumed() {
      return consumed;
    },
    async read(n) {
      while (queued < n && (await pull())) {
        // keep pulling until n bytes are queued or the stream ends
      }
      return take(n);
    },
    rest() {
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (queued === 0) {
            if (!(await pull())) {
              controller.close();
              return;
            }
          }
          controller.enqueue(take(queued));
        },
      });
    },
    close: async () => {
      if (!done) {
        done = true;
        await iterator.return?.();
      }
    },
  };
}

async function* readableStreamIterator(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    // Stopped early (an error or a 412): release the producer instead of leaving it paused.
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function isAsyncIterable(v: unknown): v is AsyncIterable<Uint8Array | string> {
  return (
    typeof v === "object" && v !== null && typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  );
}

/** Open an upload source. `sizeHint` is `fileSizeBytes` for streams of known length. */
export async function openSource(source: UploadSource, sizeHint?: number | null): Promise<Source> {
  if (typeof source === "string") return pathSource(source);
  if (typeof URL !== "undefined" && source instanceof URL) {
    if (source.protocol !== "file:") throw new TypeError(`Cannot upload from a ${source.protocol} URL`);
    const { fileURLToPath } = await importNodeModule<{ fileURLToPath(u: URL): string }>("url");
    return pathSource(fileURLToPath(source));
  }
  if (typeof Blob !== "undefined" && source instanceof Blob) return blobSource(source);
  if (source instanceof ArrayBuffer) return bytesSource(new Uint8Array(source));
  if (ArrayBuffer.isView(source)) {
    return bytesSource(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
  }
  if (typeof ReadableStream !== "undefined" && source instanceof ReadableStream) {
    return streamSource(readableStreamIterator(source), sizeHint ?? null);
  }
  if (isAsyncIterable(source)) return streamSource(source, sizeHint ?? null);
  throw new TypeError(
    "file must be a path, file: URL, Blob, ArrayBuffer, Uint8Array, ReadableStream or AsyncIterable of bytes",
  );
}

/** Default `fileName`: the path's basename, a File's name, else "upload.bin". */
export function defaultFileName(source: UploadSource): string {
  let name: unknown;
  if (typeof source === "string") name = source;
  else if (typeof URL !== "undefined" && source instanceof URL) name = decodeURIComponent(source.pathname);
  else if (typeof source === "object" && source !== null) {
    name = (source as { name?: unknown }).name ?? (source as { path?: unknown }).path;
  }
  if (typeof name !== "string" || !name) return "upload.bin";
  return name.split(/[\\/]/).pop() || "upload.bin";
}

/** Round up to a multiple of 256 KiB (GCS requires it for every chunk but the last). */
export function roundChunkSize(chunkSize: number): number {
  if (!(chunkSize > 0)) throw new RangeError("chunkSize must be positive");
  return Math.ceil(chunkSize / CHUNK_GRANULARITY) * CHUNK_GRANULARITY;
}

// ---------------------------------------------------------------------------------------
// The algorithm (mirrors python/src/framequery/_uploads.py)

export interface UploadContext {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  userAgent: string | null;
  log: Log;
}

export interface UploadTargetLike {
  url: string;
  resumableUrl: string | null;
  headers: Record<string, string>;
}

type Outcome = { status: number; headers: Headers } | { error: unknown };

const statusOf = (o: Outcome): number | null => ("status" in o ? o.status : null);
const isOk = (o: Outcome): boolean => statusOf(o) === 200 || statusOf(o) === 201;
const is308 = (o: Outcome): boolean => statusOf(o) === 308;
/** 412: the signed precondition failed, so the object is already stored. The upload is complete. */
const isStored = (o: Outcome): boolean => statusOf(o) === 412;
const isRetryable = (o: Outcome): boolean => {
  const s = statusOf(o);
  return s === null || s === 408 || s === 429 || (s >= 500 && s <= 599);
};

function failure(o: Outcome, offset: number, what: string): UploadError {
  if ("error" in o) {
    const detail = o.error instanceof Error ? o.error.message || o.error.name : String(o.error);
    return new UploadError(`${what} failed: ${detail}`, { status: null, offset });
  }
  return new UploadError(`${what} failed with HTTP ${o.status} at byte ${offset}`, { status: o.status, offset });
}

/** Next offset from a 308's `Range: bytes=0-<n>` (no header: nothing persisted). */
function persisted(o: Outcome): number {
  if (!("status" in o)) return 0;
  const m = /bytes=(\d+)-(\d+)/.exec(o.headers.get("range") ?? "");
  return m ? Number(m[2]) + 1 : 0;
}

async function send(
  ctx: UploadContext,
  method: string,
  url: string,
  headers: Record<string, string>,
  body: Body | null,
): Promise<Outcome> {
  const h: Record<string, string> = { ...headers };
  if (ctx.userAgent) h["User-Agent"] = ctx.userAgent;
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: h,
    body: (body ?? new Uint8Array(0)) as BodyInit,
    signal: timeoutSignal(UPLOAD_TIMEOUT_MS),
  };
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) init.duplex = "half";
  // The query string of a signed URL is a credential: never log it.
  const safeUrl = url.split("?")[0];
  try {
    const response = await ctx.fetch(url, init);
    await response.arrayBuffer().catch(() => undefined);
    ctx.log.debug(`upload ${method} ${safeUrl} -> ${response.status}`);
    return { status: response.status, headers: response.headers };
  } catch (error) {
    ctx.log.debug(`upload ${method} ${safeUrl} -> error ${String(error)}`);
    return { error };
  }
}

/** One PUT with the signed headers; retried from byte 0 when the source is seekable. */
export async function singlePut(
  ctx: UploadContext,
  url: string,
  headers: Record<string, string>,
  source: Source,
  onProgress?: UploadProgressCallback,
): Promise<void> {
  const h = { ...headers };
  if (source.size !== null) h["Content-Length"] = String(source.size);
  let failures = 0;
  for (;;) {
    const body = source.seekable ? await source.slice(0, source.size) : source.rest();
    const out = await send(ctx, "PUT", url, h, body);
    if (isOk(out) || isStored(out)) {
      if (isStored(out)) ctx.log.info("upload: storage already holds the object (412); treating it as uploaded");
      const sent = source.size ?? (source.seekable ? 0 : source.consumed);
      await onProgress?.(sent, sent);
      return;
    }
    if (source.seekable && isRetryable(out) && failures < UPLOAD_MAX_RETRIES) {
      failures += 1;
      await ctx.sleep(backoffDelay(failures));
      continue;
    }
    throw failure(out, 0, "Upload");
  }
}

export interface UploadOptions {
  chunkSize: number;
  threshold: number;
  onProgress?: UploadProgressCallback;
}

export async function uploadToTarget(
  ctx: UploadContext,
  target: UploadTargetLike,
  source: Source,
  options: UploadOptions,
): Promise<void> {
  if ((source.size !== null && source.size <= options.threshold) || !target.resumableUrl) {
    return singlePut(ctx, target.url, target.headers, source, options.onProgress);
  }
  return resumable(ctx, target.resumableUrl, target.headers, source, options);
}

async function resumable(
  ctx: UploadContext,
  resumableUrl: string,
  headers: Record<string, string>,
  source: Source,
  { chunkSize, onProgress }: UploadOptions,
): Promise<void> {
  // 1. Open the session (the only resumable request that carries the signed headers).
  const startHeaders = { ...headers, "x-goog-resumable": "start" };
  let failures = 0;
  let session: string;
  for (;;) {
    const out = await send(ctx, "POST", resumableUrl, startHeaders, null);
    if (isStored(out)) {
      ctx.log.info("upload: storage already holds the object (412); treating it as uploaded");
      if (source.size !== null) await onProgress?.(source.size, source.size);
      return;
    }
    if (isOk(out) && "status" in out) {
      const location = out.headers.get("location");
      if (!location)
        throw new UploadError("Resumable session start returned no Location header", { status: out.status });
      session = location;
      break;
    }
    if (isRetryable(out) && failures < UPLOAD_MAX_RETRIES) {
      failures += 1;
      await ctx.sleep(backoffDelay(failures));
      continue;
    }
    throw failure(out, 0, "Resumable session start");
  }

  // 2. Send chunks.
  let total: number | null = source.size; // null while a stream's length is unknown
  let offset = 0;
  let acknowledged = 0; // highest offset GCS confirmed (progress and the failure counter)
  failures = 0;
  let buf: Uint8Array = new Uint8Array(0);
  let bufStart = 0;
  let eof = false;

  const acknowledge = async (to: number): Promise<void> => {
    offset = to;
    if (to > acknowledged) {
      acknowledged = to;
      failures = 0;
      await onProgress?.(to, total);
    }
  };

  for (;;) {
    let body: Body;
    let end: number;
    if (source.seekable) {
      end = Math.min(offset + chunkSize, source.size);
      body = await source.slice(offset, end);
    } else {
      if (offset < bufStart) {
        throw new UploadError("GCS asked to resend bytes a non-seekable stream no longer holds", { offset });
      }
      buf = buf.subarray(offset - bufStart);
      bufStart = offset;
      // Hold one chunk plus one byte, so we know whether this chunk is the last one.
      while (buf.byteLength < chunkSize + 1 && !eof) {
        const data = await source.read(chunkSize + 1 - buf.byteLength);
        if (data.byteLength === 0) eof = true;
        else buf = concat(buf, data);
      }
      if (eof) {
        const length = bufStart + buf.byteLength;
        if (total !== null && total !== length) {
          throw new UploadError(`The stream ended after ${length} bytes; fileSizeBytes said ${total}`, { offset });
        }
        total = length;
      }
      const n = Math.min(chunkSize, buf.byteLength);
      body = buf.slice(0, n);
      end = offset + n;
    }

    const known = total ?? "*";
    const contentRange = end > offset ? `bytes ${offset}-${end - 1}/${known}` : `bytes */${known}`;
    let out = await send(
      ctx,
      "PUT",
      session,
      { "Content-Range": contentRange, "Content-Length": String(end - offset) },
      body,
    );

    if (is308(out)) {
      await acknowledge(persisted(out));
      continue;
    }

    if (!isOk(out) && !isStored(out) && isRetryable(out)) {
      // Back off, then ask GCS how much it has (DESIGN.md 9, step 4).
      for (;;) {
        failures += 1;
        if (failures > UPLOAD_MAX_RETRIES) throw failure(out, offset, "Upload");
        await ctx.sleep(backoffDelay(failures));
        out = await send(
          ctx,
          "PUT",
          session,
          { "Content-Range": `bytes */${total ?? "*"}`, "Content-Length": "0" },
          null,
        );
        if (isOk(out) || isStored(out) || is308(out)) break;
        if (!isRetryable(out)) throw failure(out, offset, "Upload status query");
      }
      if (is308(out)) {
        await acknowledge(persisted(out));
        continue;
      }
    }

    if (isOk(out) || isStored(out)) {
      if (isStored(out)) ctx.log.info("upload: storage already holds the object (412); treating it as uploaded");
      const final: number = total ?? Math.max(acknowledged, end); // finished before we saw EOF
      if (final > acknowledged || final === 0) await onProgress?.(final, final);
      return;
    }

    throw failure(out, offset, "Upload");
  }
}
