import { readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { isInside } from "../src/files.js";
import { bytes, clock, usd } from "../src/format.js";
import { pageByChars, parseCaptions, parseCursor } from "../src/paging.js";
import { canonicalMetadata, idempotencyKey } from "../src/session.js";
import { VERSION } from "../src/version.js";

describe("loadConfig", () => {
  it("has the documented defaults", () => {
    const c = loadConfig({}, "/work");
    expect(c).toEqual({
      apiKey: undefined,
      baseURL: undefined,
      allowedDirs: null,
      maxSpendCents: 2000,
      maxJobMinutes: 180,
      maxActiveJobs: 3,
      readOnly: false,
      cwd: "/work",
      problems: [],
    });
  });

  it("reads every variable; empty strings count as unset", () => {
    const c = loadConfig({
      FRAMEQUERY_API_KEY: " fq_live_abc ",
      FRAMEQUERY_BASE_URL: "https://staging.example/v1/api",
      FRAMEQUERY_ALLOWED_DIRS: ["/a", " /b ", ""].join(delimiter),
      FRAMEQUERY_MAX_SPEND_CENTS: "0",
      FRAMEQUERY_MAX_JOB_MINUTES: "30",
      FRAMEQUERY_MAX_ACTIVE_JOBS: "1",
      FRAMEQUERY_READ_ONLY: "TRUE",
    });
    expect(c).toMatchObject({
      apiKey: "fq_live_abc",
      baseURL: "https://staging.example/v1/api",
      allowedDirs: ["/a", "/b"],
      maxSpendCents: 0,
      maxJobMinutes: 30,
      maxActiveJobs: 1,
      readOnly: true,
      problems: [],
    });
    expect(loadConfig({ FRAMEQUERY_API_KEY: "", FRAMEQUERY_ALLOWED_DIRS: "  " })).toMatchObject({
      apiKey: undefined,
      allowedDirs: null,
    });
  });

  it("reports invalid values (and fails safe on READ_ONLY)", () => {
    const c = loadConfig({
      FRAMEQUERY_MAX_SPEND_CENTS: "20 dollars",
      FRAMEQUERY_MAX_JOB_MINUTES: "0",
      FRAMEQUERY_MAX_ACTIVE_JOBS: "-1",
      FRAMEQUERY_READ_ONLY: "maybe",
    });
    expect(c.maxSpendCents).toBe(2000);
    expect(c.readOnly).toBe(true);
    expect(c.problems).toEqual([
      'FRAMEQUERY_READ_ONLY must be true or false (got "maybe").',
      'FRAMEQUERY_MAX_SPEND_CENTS must be a whole number ≥ 0 (got "20 dollars").',
      'FRAMEQUERY_MAX_JOB_MINUTES must be a whole number ≥ 1 (got "0").',
      'FRAMEQUERY_MAX_ACTIVE_JOBS must be a whole number ≥ 1 (got "-1").',
    ]);
  });
});

describe("helpers", () => {
  it("formats times, money and sizes", () => {
    expect(clock(0)).toBe("00:00.0");
    expect(clock(12.44)).toBe("00:12.4");
    expect(clock(612.4)).toBe("10:12.4");
    expect(clock(3725.25)).toBe("1:02:05.3");
    expect(clock(59.96)).toBe("01:00.0");
    expect(usd(77)).toBe("$0.77");
    expect(bytes(1_234_567_890)).toBe("1.2 GB");
    expect(bytes(512)).toBe("512 B");
  });

  it("isInside rejects the directory itself, parents, siblings with a shared prefix and '..'", () => {
    const d = resolve("/data/videos");
    expect(isInside(d, join(d, "a.mp4"))).toBe(true);
    expect(isInside(d, join(d, "..foo", "a.mp4"))).toBe(true);
    expect(isInside(d, d)).toBe(false);
    expect(isInside(d, resolve("/data/videos-old/a.mp4"))).toBe(false);
    expect(isInside(d, resolve("/data/a.mp4"))).toBe(false);
  });

  it("idempotency keys ignore metadata order and change with the options", () => {
    const k = (m: Record<string, string>, mode = "all") =>
      idempotencyKey(["url", "https://x/a.mp4", mode, canonicalMetadata(m)]);
    expect(k({ a: "1", b: "2" })).toBe(k({ b: "2", a: "1" }));
    expect(k({ a: "1" })).not.toBe(k({ a: "2" }));
    expect(k({}, "all")).not.toBe(k({}, "vision"));
    expect(k({})).toMatch(/^fq-mcp-[0-9a-f]{64}$/);
  });

  it("parses cursors strictly", () => {
    expect(parseCursor(undefined, "seg", "t")).toBe(0);
    expect(parseCursor("seg:42", "seg", "t")).toBe(42);
    expect(() => parseCursor("cue:42", "seg", "t")).toThrow(/for this format/);
    expect(() => parseCursor("seg:-1", "seg", "t")).toThrow(/not a t cursor/);
  });

  it("cuts a single item larger than the page instead of returning nothing", () => {
    const units = [
      { start: 0, end: 1, text: "x".repeat(50) },
      { start: 1, end: 2, text: "short" },
    ];
    const page = pageByChars(units, 0, {}, 20, "\n");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.text).toBe(`${"x".repeat(19)}…`);
    expect(page.next).toBe(1);
  });

  it("parses SRT and WebVTT cues (CRLF, BOM, NOTE and STYLE blocks)", () => {
    const srt = "﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n\r\n2\r\n01:00:00,250 --> 01:00:03,000\r\nWorld\r\n";
    const s = parseCaptions(srt);
    expect(s.header).toBeNull();
    expect(s.cues.map((c) => [c.start, c.end])).toEqual([
      [1, 2.5],
      [3600.25, 3603],
    ]);
    expect(s.cues[1]?.text).toBe("2\n01:00:00,250 --> 01:00:03,000\nWorld");

    const vtt =
      "WEBVTT - talk\n\nSTYLE\n::cue { color: red }\n\nNOTE written by hand\n\nintro\n00:05.000 --> 00:07.120 align:start\n<v Ana>Hi\n";
    const v = parseCaptions(vtt);
    expect(v.header).toBe("WEBVTT - talk\n\nSTYLE\n::cue { color: red }");
    expect(v.cues).toEqual([{ start: 5, end: 7.12, text: "intro\n00:05.000 --> 00:07.120 align:start\n<v Ana>Hi" }]);
  });
});

describe("package", () => {
  it("VERSION matches package.json, which depends on framequery ^0.2.0 and ships a bin", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
    expect(VERSION).toBe(pkg.version);
    expect(pkg.name).toBe("@framequery/mcp");
    expect(pkg.dependencies.framequery).toBe("^0.2.0");
    expect(pkg.bin["framequery-mcp"]).toBe("./dist/cli.js");
    expect(pkg.engines.node).toBe(">=20");
  });
});
