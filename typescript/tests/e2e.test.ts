/**
 * End to end over real sockets with the runtime's own fetch: a local server plays both the API and
 * storage, and records the raw headers of every request (what a mocked fetch cannot show: what the
 * runtime adds or drops, Content-Length vs chunked, file-backed Blob bodies).
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { FrameQuery } from "../src/index.js";
import { clearEnv } from "./helpers.js";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

const JOB_ID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10";
const SIGNED = {
  "Content-Type": "application/octet-stream",
  "x-goog-meta-job-id": JOB_ID,
  "x-goog-meta-source": "api",
  "x-goog-if-generation-match": "0",
  "x-goog-content-length-range": "0,1000000",
};

let server: Server;
let base = "";
let seen: Seen[] = [];
let resumable = true;
let stored = 0;

function read(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await read(req);
    const headers: Record<string, string> = {};
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers[(req.rawHeaders[i] as string).toLowerCase()] = req.rawHeaders[i + 1] as string;
    }
    const path = req.url ?? "";
    seen.push({ method: req.method ?? "", path, headers, body });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "x-request-id": "req_e2e" });
      res.end(JSON.stringify({ data, requestId: "req_e2e" }));
    };
    if (req.method === "POST" && path === "/v1/api/jobs") {
      json(200, {
        jobId: JOB_ID,
        state: "awaiting_upload",
        status: "PENDING_UPLOAD",
        processingMode: "all",
        format: { tier: "standard" },
        stages: { ingest: { status: "pending" }, vision: { status: "pending" }, transcript: { status: "pending" } },
        metadata: {},
        uploadUrl: `${base}/storage/put?X-Goog-Signature=abc`,
        ...(resumable ? { resumableUploadUrl: `${base}/storage/start?X-Goog-Signature=def` } : {}),
        uploadMethod: "PUT",
        uploadHeaders: SIGNED,
        expiresInSeconds: 3600,
        maxUploadBytes: 1000000,
      });
    } else if (req.method === "GET" && path === "/v1/api/formats") {
      json(200, { standard: ["mp4"] });
    } else if (req.method === "PUT" && path.startsWith("/storage/put")) {
      res.writeHead(200).end();
    } else if (req.method === "POST" && path.startsWith("/storage/start")) {
      stored = 0;
      res.writeHead(201, { location: `${base}/storage/session?upload_id=s1` }).end();
    } else if (req.method === "PUT" && path.startsWith("/storage/session")) {
      const m = /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(headers["content-range"] ?? "");
      if (m) stored = Number(m[2]) + 1;
      if (m && m[3] !== "*" && stored === Number(m[3])) res.writeHead(200).end();
      else res.writeHead(308, { range: `bytes=0-${stored - 1}` }).end();
    } else {
      json(404, { error: "Not found.", code: "NOT_FOUND" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  clearEnv();
  seen = [];
  resumable = true;
});

function fq(): FrameQuery {
  return new FrameQuery({
    apiKey: "fq_live_e2e_secret",
    baseURL: `${base}/v1/api`,
    defaultHeaders: { "X-Team": "e2e" },
  });
}

function expectOnlySigned(h: Record<string, string>, extra: string[]): void {
  for (const [k, v] of Object.entries(SIGNED)) expect(h[k.toLowerCase()], k).toBe(v);
  for (const banned of ["authorization", "x-api-key", "idempotency-key", "x-team", "cookie"]) {
    expect(h[banned], banned).toBeUndefined();
  }
  // Every signed header, and no other x-goog-* header but the protocol's x-goog-resumable.
  const ours = Object.keys(h).filter(
    (k) => (k.startsWith("x-goog-") && k !== "x-goog-resumable") || k === "content-type",
  );
  expect(ours.sort()).toEqual(
    Object.keys(SIGNED)
      .map((k) => k.toLowerCase())
      .sort(),
  );
  for (const k of extra) expect(h[k], k).toBeDefined();
}

describe("over real sockets", () => {
  it("a file path: one PUT with exactly the signed headers and a Content-Length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fq-e2e-"));
    const file = join(dir, "clip.mp4");
    const data = Buffer.alloc(5000, 3);
    writeFileSync(file, data);
    const progress: [number, number | null][] = [];
    await fq().jobs.create(file, {
      onUploadProgress: (s, t) => {
        progress.push([s, t]);
      },
    });
    const [api, put] = seen as [Seen, Seen];
    expect(api.headers.authorization).toBe("Bearer fq_live_e2e_secret");
    expect(api.headers["x-team"]).toBe("e2e");
    expect(api.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(api.body.toString()).fileName).toBe("clip.mp4");
    expect(put.method).toBe("PUT");
    expect(put.path).toBe("/storage/put?X-Goog-Signature=abc");
    expectOnlySigned(put.headers, ["content-length", "user-agent"]);
    expect(put.headers["content-length"]).toBe("5000");
    expect(put.headers["transfer-encoding"]).toBeUndefined();
    expect(put.headers["user-agent"]).toMatch(/^framequery-typescript\/0\.2\.0/);
    expect(put.body.equals(data)).toBe(true);
    expect(progress).toEqual([[5000, 5000]]);
  });

  it("a resumable session: signed headers on the start POST only, chunks with Content-Range", async () => {
    const data = Buffer.from(Array.from({ length: 600 * 1024 }, (_, i) => i % 251));
    await fq().jobs.create(new Blob([data], { type: "video/mp4" }), {
      fileName: "big.mp4",
      chunkSize: 256 * 1024,
      resumableThreshold: 1024,
    });
    const [, start, ...chunks] = seen as [Seen, Seen, ...Seen[]];
    expect(start.method).toBe("POST");
    expectOnlySigned(start.headers, ["x-goog-resumable"]);
    expect(start.headers["x-goog-resumable"]).toBe("start");
    expect(chunks.map((c) => c.headers["content-range"])).toEqual([
      `bytes 0-262143/${data.length}`,
      `bytes 262144-524287/${data.length}`,
      `bytes 524288-614399/${data.length}`,
    ]);
    for (const c of chunks) {
      expect(c.headers["content-type"]).toBeUndefined(); // the Blob's type never leaks
      expect(c.headers["x-goog-if-generation-match"]).toBeUndefined();
      expect(c.headers.authorization).toBeUndefined();
      expect(c.headers["content-length"]).toBe(String(c.body.length));
    }
    expect(Buffer.concat(chunks.map((c) => c.body)).equals(data)).toBe(true);
  });

  it("a stream without a resumable URL: one chunked PUT with the signed headers", async () => {
    resumable = false;
    const data = Buffer.alloc(70000, 9);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < data.length; i += 7000) controller.enqueue(data.subarray(i, i + 7000));
        controller.close();
      },
    });
    const progress: [number, number | null][] = [];
    await fq().jobs.create(stream, {
      fileName: "live.ts",
      onUploadProgress: (s, t) => {
        progress.push([s, t]);
      },
    });
    const put = seen[1] as Seen;
    expectOnlySigned(put.headers, []);
    expect(put.headers["content-length"]).toBeUndefined();
    expect(put.headers["transfer-encoding"]).toBe("chunked");
    expect(put.body.equals(data)).toBe(true);
    expect(progress).toEqual([[70000, 70000]]);
  });

  it("keyless discovery sends no key over the wire", async () => {
    await fq().formats.list();
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers["x-team"]).toBe("e2e");
  });
});
