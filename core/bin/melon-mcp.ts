#!/usr/bin/env node
/**
 * `melon-mcp` from a source checkout (`node --import tsx core/bin/melon-mcp.ts`): the stdio bridge to Melon's MCP
 * server (docs/AGENT-SESSIONS.md §14.1). The bridge itself is core/src/agents/mcp/bridge.ts, compiled with the Core;
 * packaged runtimes start it through `bin/melon-mcp` (tooling/package-core.mjs) or `melon-service mcp`.
 */
import { runBridge } from "../src/agents/mcp/bridge.js";

runBridge().then(
  () => process.exit(0),
  (e: unknown) => {
    process.stderr.write(`[melon-mcp] ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  },
);
