/** Node 18 has no fs.openAsBlob: paths are read range by range through a file handle. */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, openAsBlob: undefined }, openAsBlob: undefined };
});

import { openSource } from "../src/uploads.js";

it("reads byte ranges from a file handle when openAsBlob is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fq-n18-"));
  const file = join(dir, "a.bin");
  const data = new Uint8Array(1000).map((_, i) => i % 251);
  writeFileSync(file, data);
  const source = await openSource(file);
  try {
    expect(source.seekable).toBe(true);
    if (!source.seekable) return;
    expect(source.size).toBe(1000);
    const part = await source.slice(100, 400);
    expect(part).toBeInstanceOf(Uint8Array);
    expect(part).not.toBeInstanceOf(Blob);
    expect(Array.from(part as Uint8Array)).toEqual(Array.from(data.subarray(100, 400)));
  } finally {
    await source.close();
  }
});
