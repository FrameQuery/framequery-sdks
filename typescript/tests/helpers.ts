/** Shared test helpers: fixture loading, a scripted fetch, a fake clock, snake_case matching. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import type { FrameQuery } from "../src/index.js";

export const CONFORMANCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "conformance");

// biome-ignore lint/suspicious/noExplicitAny: fixtures are free-form JSON
export type Json = any;

export function load(name: string): Json {
  return JSON.parse(readFileSync(join(CONFORMANCE_DIR, name), "utf-8"));
}

/** A canned response: `{status, headers, body}` (body = JSON value or text), or a transport failure. */
export interface Canned {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  network_error?: boolean;
  timeout?: boolean;
}

export interface Recorded {
  method: string;
  url: string;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: Uint8Array;
}

function headerRecord(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** A `fetch` that serves canned responses in order and records every request (body fully read). */
export class Script {
  readonly requests: Recorded[] = [];
  private readonly responses: Canned[];

  constructor(responses: Canned[]) {
    this.responses = [...responses];
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body =
      init.body === undefined || init.body === null
        ? new Uint8Array(0)
        : new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
    this.requests.push({ method: init.method ?? "GET", url, headers: headerRecord(init.headers), body });
    const r = this.responses.shift();
    if (!r) throw new Error(`unexpected request: ${init.method} ${url}`);
    if (r.network_error) throw new TypeError("fetch failed");
    if (r.timeout) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const headers = new Headers(r.headers ?? {});
    let content: string | null = null;
    if (typeof r.body === "string") content = r.body;
    else if (r.body !== undefined && r.body !== null) {
      content = JSON.stringify(r.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    return new Response(content, { status: r.status ?? 200, headers });
  };

  json(i: number): Json {
    const raw = new TextDecoder().decode(this.requests[i]?.body ?? new Uint8Array(0));
    return raw ? JSON.parse(raw) : null;
  }

  query(i: number): Record<string, string> {
    return Object.fromEntries(new URL(this.requests[i]?.url ?? "").searchParams.entries());
  }
}

/** Starts at 0 and only advances inside `sleep` (milliseconds). */
export class FakeClock {
  nowMs = 0;
  readonly sleepsMs: number[] = [];

  readonly sleep = async (ms: number): Promise<void> => {
    this.sleepsMs.push(ms);
    this.nowMs += ms;
  };

  get sleepsSeconds(): number[] {
    return this.sleepsMs.map((ms) => ms / 1000);
  }
}

export function installClock(client: FrameQuery, clock: FakeClock): void {
  client._sleep = clock.sleep;
  client._now = () => clock.nowMs;
}

export const camel = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** snake_case keys -> camelCase, recursively; `metadata` values are maps and keep their keys. */
export function camelizeDeep(value: Json): Json {
  if (Array.isArray(value)) return value.map(camelizeDeep);
  if (value && typeof value === "object") {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) out[camel(k)] = k === "metadata" ? v : camelizeDeep(v);
    return out;
  }
  return value;
}

function approxEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "boolean" || typeof b === "boolean") return a === b;
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9;
  return a === b;
}

/**
 * `expected` lists snake_case fields (nested) that `actual` must match. A key is looked up as
 * given first (map keys such as metadata, links and headers are never converted), then in
 * camelCase.
 */
export function assertMatches(actual: Json, expected: Json, path = "result"): void {
  if (expected !== null && typeof expected === "object" && !Array.isArray(expected)) {
    expect(actual, `${path}: expected an object`).toBeTypeOf("object");
    expect(actual, `${path}: expected an object, got null`).not.toBeNull();
    for (const [key, value] of Object.entries(expected)) {
      const name = key in actual ? key : camel(key);
      expect(name in actual, `${path}.${key}: missing (have ${Object.keys(actual).sort().join(", ")})`).toBe(true);
      assertMatches(actual[name], value, `${path}.${name}`);
    }
  } else if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path}: expected a list`).toBe(true);
    expect(actual.length, `${path}: length`).toBe(expected.length);
    expected.forEach((e: Json, i: number) => {
      assertMatches(actual[i], e, `${path}[${i}]`);
    });
  } else {
    expect(approxEqual(actual, expected), `${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`).toBe(
      true,
    );
  }
}

export function clearEnv(): void {
  for (const name of ["FRAMEQUERY_API_KEY", "FRAMEQUERY_BASE_URL", "FRAMEQUERY_WEBHOOK_SECRET", "FRAMEQUERY_LOG"]) {
    delete process.env[name];
  }
}

/** Source bytes where byte i = i mod 251 (uploads.json). */
export function sourceBytes(size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = i % 251;
  return out;
}
