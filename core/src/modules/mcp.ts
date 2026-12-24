/**
 * MCP module. Reads the Space's mcp.json (external store, or in-repo if the
 * user opted in), lists configured servers, and actually **connects** to them via the official
 * MCP SDK (stdio or streamable-http transport), exposing their tool list to the agents/UI.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServerInfo, Space, SpaceId } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logDebug } from "../log.js";

interface McpConfigEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  /** Sent with every request to `url`, as written: `Authorization: Bearer …`. Nothing is filled in from the environment,
   *  so a config that came with a project can't send this computer's keys anywhere. */
  headers?: Record<string, string>;
  type?: "stdio" | "http";
}

// Minimal shape of an MCP client we keep around (typed loosely; SDK loaded dynamically).
interface McpClient {
  close(): Promise<void>;
  listTools(): Promise<{ tools: { name: string }[] }>;
}

export const mcpModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  // Live connections keyed by `${spaceId}:${name}`.
  const clients = new Map<string, McpClient>();
  const key = (s: SpaceId, n: string) => `${s}:${n}`;

  async function readConfig(space: Space): Promise<Record<string, McpConfigEntry>> {
    const candidates = [
      join(ctx.config.spacesDir, space.id, "mcp.json"),
      ...(space.folder ? [join(space.folder.path, ".mcp.json"), join(space.folder.path, "mcp.json")] : []),
    ];
    for (const path of candidates) {
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as { mcpServers?: Record<string, McpConfigEntry> };
        return raw.mcpServers ?? {};
      } catch {
        /* try next candidate */
      }
    }
    return {};
  }

  function info(name: string, e: McpConfigEntry, connected: boolean, tools?: string[], error?: string): McpServerInfo {
    return {
      name,
      transport: e.url ? "http" : "stdio",
      command: e.command,
      args: e.args,
      url: e.url,
      connected,
      tools,
      error,
    };
  }

  async function connect(space: Space, name: string, e: McpConfigEntry): Promise<McpServerInfo> {
    try {
      const { Client } = (await import("@modelcontextprotocol/sdk/client/index.js")) as {
        Client: new (info: { name: string; version: string }) => McpClient & { connect(t: unknown): Promise<void> };
      };
      let transport: unknown;
      if (e.url) {
        const { StreamableHTTPClientTransport } =
          (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")) as {
            StreamableHTTPClientTransport: new (url: URL, opts?: { requestInit?: RequestInit }) => unknown;
          };
        transport = new StreamableHTTPClientTransport(new URL(e.url), e.headers ? { requestInit: { headers: e.headers } } : undefined);
      } else {
        const { StdioClientTransport } = (await import("@modelcontextprotocol/sdk/client/stdio.js")) as {
          StdioClientTransport: new (opts: {
            command: string;
            args?: string[];
            env?: Record<string, string>;
            cwd?: string;
          }) => unknown;
        };
        if (!e.command) throw new Error("stdio MCP server needs a `command`");
        transport = new StdioClientTransport({
          command: e.command,
          args: e.args,
          env: e.env,
          cwd: space.folder?.path,
        });
      }
      const client = new Client({ name: "melon", version: "0.0.1" });
      await client.connect(transport);
      clients.set(key(space.id, name), client);
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);
      ctx.bus.emit("notify", {
        level: "info",
        title: `MCP connected: ${name}`,
        body: `${toolNames.length} tools`,
        spaceId: space.id,
      });
      return info(name, e, true, toolNames);
    } catch (err) {
      return info(name, e, false, undefined, String(err));
    }
  }

  return {
    name: "mcp",
    handlers: {
      "mcp.list": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        const cfg = await readConfig(space);
        return Object.entries(cfg).map(([name, e]) => info(name, e, clients.has(key(spaceId, name))));
      },
      "mcp.connect": async ({ spaceId, name }) => {
        const space = await ctx.requireSpace(spaceId);
        const cfg = await readConfig(space);
        const entry = cfg[name];
        if (!entry) throw new Error(`no MCP server '${name}' in mcp.json`);
        return connect(space, name, entry);
      },
      "mcp.disconnect": async ({ spaceId, name }) => {
        const k = key(spaceId, name);
        await clients
          .get(k)
          ?.close()
          .catch((e) => logDebug("mcp", "close failed", e));
        clients.delete(k);
      },
    },
    async dispose() {
      for (const c of clients.values()) await c.close().catch((e) => logDebug("mcp", "close failed", e));
      clients.clear();
    },
  };
};
