/** Connects an MCP client to the server over the SDK's in-memory transport, with the fake API behind the SDK's `fetch`. */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type CallToolResult, ListRootsRequestSchema, type Progress } from "@modelcontextprotocol/sdk/types.js";
import { FrameQuery } from "framequery";

import { type Config, loadConfig } from "../src/config.js";
import { createFrameQueryMcpServer, type FrameQueryMcpServer } from "../src/server.js";
import { BASE_URL, FakeApi, type Wire } from "./fake-api.js";

export interface HarnessOptions {
  config?: Partial<Config>;
  fake?: FakeApi;
  /** Client roots (absolute directories); also advertises the roots capability. */
  roots?: string[];
  watchIntervalMs?: number;
  /** Build the client inside the server from `fetch` instead of passing a ready one. */
  viaFetchOption?: boolean;
}

export interface Harness {
  client: Client;
  fake: FakeApi;
  mcp: FrameQueryMcpServer;
  logs: string[];
  /** Virtual milliseconds the SDK slept (waits only advance this clock). */
  slept(): number;
  call(name: string, args?: Wire, onprogress?: (p: Progress) => void): Promise<ToolResult>;
  close(): Promise<void>;
}

export interface ToolResult extends CallToolResult {
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: structured content is asserted field by field
  data: any;
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({}, process.cwd()), apiKey: "fq_test_key", baseURL: BASE_URL, ...overrides };
}

export async function connect(opts: HarnessOptions = {}): Promise<Harness> {
  const fake = opts.fake ?? new FakeApi();
  const config = testConfig(opts.config);
  const logs: string[] = [];
  let slept = 0;
  let mcp: FrameQueryMcpServer;
  if (opts.viaFetchOption) {
    mcp = createFrameQueryMcpServer({
      config,
      fetch: fake.fetch,
      watchIntervalMs: opts.watchIntervalMs ?? 0,
      log: (m) => logs.push(m),
    });
  } else {
    const fq = new FrameQuery({ apiKey: config.apiKey, baseURL: config.baseURL, fetch: fake.fetch, maxRetries: 0 });
    // A virtual clock: SDK waits advance it instantly.
    let now = Date.UTC(2026, 9, 13, 12, 0, 0);
    fq._now = () => now;
    fq._sleep = async (ms: number) => {
      now += ms;
      slept += ms;
    };
    mcp = createFrameQueryMcpServer({
      config,
      client: fq,
      watchIntervalMs: opts.watchIntervalMs ?? 0,
      log: (m) => logs.push(m),
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.server.connect(serverTransport);
  const client = new Client(
    { name: "vitest", version: "1.0.0" },
    { capabilities: opts.roots ? { roots: { listChanged: true } } : {} },
  );
  if (opts.roots) {
    const roots = opts.roots;
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: roots.map((r) => ({ uri: pathToFileURL(r).href, name: r })),
    }));
  }
  await client.connect(clientTransport);
  return {
    client,
    fake,
    mcp,
    logs,
    slept: () => slept,
    async call(name, args = {}, onprogress) {
      const res = (await client.callTool(
        { name, arguments: args },
        undefined,
        onprogress ? { onprogress } : {},
      )) as CallToolResult;
      const first = res.content[0];
      return { ...res, text: first?.type === "text" ? first.text : "", data: res.structuredContent };
    },
    async close() {
      await client.close();
      await mcp.close();
    },
  };
}

/** A fresh temporary directory (real path), removed by the returned cleanup. */
export function tempDir(prefix = "fq-mcp-"): { dir: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Resolves once `predicate` holds (real time), or rejects after `ms`. */
export async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
