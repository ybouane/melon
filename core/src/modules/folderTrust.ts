/**
 * Folder trust (trust.status / trust.set). A project's own files can make an agent run programs (hooks, MCP servers,
 * pre-approved commands): until the person trusts the folder, agents start with the person's settings only.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import type { Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { isTrustedFolder, setTrustedFolder } from "../trust.js";
import { forgetRepoRisk } from "./gitSafe.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { rootArg, sshExec } from "./remote-fs.js";

/** Settings that run a program, or let the agent run one without asking. */
const RUNNING_SETTINGS = [
  "hooks",
  "env",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
  "statusLine",
  "fileSuggestion",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "enabledPlugins",
  "extraKnownMarketplaces",
];
const FILES = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"];

/** Whether the text of one of `FILES` can run something. A file that doesn't parse counts. */
export function runsPrograms(name: string, text: string): boolean {
  if (!text.trim()) return false;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return true;
  }
  if (name.endsWith(".mcp.json")) return Object.keys((json.mcpServers as object | undefined) ?? {}).length > 0;
  const permissions = json.permissions as { allow?: unknown[]; defaultMode?: unknown } | undefined;
  return RUNNING_SETTINGS.some((k) => json[k] !== undefined) || !!permissions?.allow?.length || !!permissions?.defaultMode;
}

/** The project files in `dir` that can run programs. */
export async function projectRisks(dir: string, ssh?: string): Promise<string[]> {
  const read = (name: string): Promise<string> =>
    ssh
      ? sshExec(ssh, `cd ${rootArg(dir)} && if [ -f ${name} ]; then cat ${name}; fi`, undefined, { idempotent: true })
      : readFile(join(dir, name), "utf8");
  const found = await Promise.all(FILES.map(async (name) => (runsPrograms(name, await read(name).catch(() => "")) ? name : null)));
  return found.filter((x): x is string => x !== null);
}

/** Whether an agent in `cwd` of `space` must leave the project's settings out. */
export async function skipProjectSettings(home: string, space: Space, cwd: string): Promise<boolean> {
  const ssh = space.folder?.ssh;
  if (isTrustedFolder(home, cwd, ssh) || (space.folder?.path && isTrustedFolder(home, space.folder.path, ssh))) return false;
  return (await projectRisks(cwd, ssh)).length > 0;
}

export const folderTrustModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const folderOf = (space: Space): string => {
    const path = space.folder?.ssh ? (space.folder.path ?? "~") : space.folder?.path;
    if (!path) throw new RpcError("invalid_params", "This Space has no folder.");
    return path;
  };
  return {
    name: "folderTrust",
    handlers: {
      "trust.status": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        if (!space.folder?.path && !space.folder?.ssh) return { trusted: false, risks: [] };
        const ssh = space.folder.ssh;
        const trusted = isTrustedFolder(ctx.config.home, folderOf(space), ssh);
        return { trusted, risks: trusted ? [] : await projectRisks(folderOf(space), ssh) };
      },
      "trust.set": async ({ spaceId, trusted }) => {
        const space = await ctx.requireSpace(spaceId);
        if (typeof trusted !== "boolean") throw new RpcError("invalid_params", "trusted must be true or false");
        setTrustedFolder(ctx.config.home, folderOf(space), space.folder?.ssh, trusted);
        forgetRepoRisk();
        ctx.bus.emit("trust.changed", { spaceId, trusted });
        return { trusted };
      },
    },
  };
};
