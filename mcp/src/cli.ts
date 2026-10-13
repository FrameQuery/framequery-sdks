#!/usr/bin/env node
/** `npx -y @framequery/mcp`: the FrameQuery MCP server on stdio. stdout carries JSON-RPC only; logs go to stderr. */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { loadConfig } from "./config.js";
import { createFrameQueryMcpServer } from "./server.js";
import { VERSION } from "./version.js";

const HELP = `framequery-mcp ${VERSION}: Model Context Protocol server for the FrameQuery API (stdio).

Usage: npx -y @framequery/mcp

Environment:
  FRAMEQUERY_API_KEY          API key (required for everything except estimate_cost)
  FRAMEQUERY_BASE_URL         API base URL (default https://api.framequery.com/v1/api)
  FRAMEQUERY_ALLOWED_DIRS     Directories local files may be uploaded from, separated by "${process.platform === "win32" ? ";" : ":"}"
                              (default: the client's roots, else the working directory)
  FRAMEQUERY_MAX_SPEND_CENTS  Cap on the estimated cost of the jobs this process submits (default 2000)
  FRAMEQUERY_MAX_JOB_MINUTES  Longer footage is cancelled as soon as its duration is known (default 180)
  FRAMEQUERY_MAX_ACTIVE_JOBS  Unfinished jobs this process may have at once (default 3)
  FRAMEQUERY_READ_ONLY        true hides process_video and cancel_job (default false)

Docs: https://github.com/framequery/framequery-sdks/tree/master/mcp
`;

function log(message: string): void {
  process.stderr.write(`[framequery-mcp] ${message}\n`);
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (arg === "--version" || arg === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(HELP);
    return;
  }

  const config = loadConfig();
  const mcp = createFrameQueryMcpServer({ config, log });
  log(
    `${VERSION} on stdio; API ${config.baseURL ?? "https://api.framequery.com/v1/api"}; ` +
      `key ${config.apiKey ? "set" : "NOT SET (only estimate_cost works)"}${config.readOnly ? "; read-only" : ""}`,
  );
  for (const problem of config.problems) log(`config: ${problem}`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await mcp.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);

  await mcp.server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  log(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
