/**
 * MCP module (PLAN.md §2.1, §7). Reads the Space's mcp.json (external store, or in-repo if
 * the user opted in) and lists configured servers. Connecting/hosting servers builds on this.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServerInfo, Space } from "@commander/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

interface McpConfigEntry {
  command?: string;
  args?: string[];
  url?: string;
  type?: "stdio" | "http";
}

export const mcpModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  async function readConfig(space: Space): Promise<McpServerInfo[]> {
    const candidates = [
      join(ctx.config.spacesDir, space.id, "mcp.json"),
      ...(space.folder ? [join(space.folder.path, ".mcp.json"), join(space.folder.path, "mcp.json")] : []),
    ];
    for (const path of candidates) {
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as { mcpServers?: Record<string, McpConfigEntry> };
        const servers = raw.mcpServers ?? {};
        return Object.entries(servers).map(([name, e]): McpServerInfo => ({
          name,
          transport: e.url ? "http" : "stdio",
          command: e.command,
          args: e.args,
          url: e.url,
          connected: false,
        }));
      } catch {
        // try next candidate
      }
    }
    return [];
  }

  return {
    name: "mcp",
    handlers: {
      "mcp.list": async ({ spaceId }) => readConfig(await ctx.requireSpace(spaceId)),
    },
  };
};
