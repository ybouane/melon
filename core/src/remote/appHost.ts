/**
 * Melon's own app serving its Spaces to other devices (`ctx.desktopApp`): only the person at this computer chooses which
 * of its folders a Space runs in and shares. No device on the other end of a connection may give a Space a folder, share
 * one or let further devices in — whatever scopes it was given when it was paired.
 *
 * Files: a device that may open a terminal in the Space browses and opens files outside its folder too, like Files on this
 * computer does (its shell reaches them anyway). Every other device stays inside the folder, and so do git, new
 * terminals' start folders and agent attachments for all of them.
 *
 * Not covered: a Melon Server set up over SSH (`ctx.desktopApp` unset), which is the person's own server and whose
 * folders are chosen from their computers by design; and a device that proved SSH access to this machine (`basis`
 * "ssh"), which has a shell here anyway.
 *
 * A terminal or an agent in a shared Space is a real shell and goes wherever its user can: sharing a Space is the
 * boundary for those. What is held here is what Melon itself serves and what it can be told to serve.
 */
import { RpcError, type Scope } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import { confineCall, runSpace, SPACE_PATCH_ALLOW } from "./spaceScope.js";

/** Calls that set up folders, import from this machine's other apps, admit devices or change how it can be reached. */
const ONLY_HERE =
  /^(spaces\.(create|importArc|importChromiumList|importChromiumRead|importFirefoxCookies|importPasswordsCsv|importBookmarksFile|importFirefoxLogins|importOpenPasswords)$|devices\.(preauthorize|setPermissions)$|pairing\.(invite|approve)$|remote\.(discovery|selfUpdate)$|cloud\.|vault\.)/;
const ACCESS_SWITCHES = ["tunnel", "direct", "directPort", "portMapping"] as const;

export interface AppHostDevice {
  scopes: readonly Scope[];
  basis: string;
}

/** Whether the rules above apply to calls from this device. */
export const heldToThisComputer = (ctx: CoreContext, device: AppHostDevice): boolean => !!ctx.desktopApp && device.basis !== "ssh";

/** The file explorer's calls: what `FILES_ANYWHERE` devices are not held to the Space's folder for. */
const FILE_CALL = /^(fs\.|search\.(find|grep|types)$)/;

export async function authorizeAppHostCall(ctx: CoreContext, method: string, params: unknown, scopes: readonly Scope[]): Promise<void> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const refuse = (): never => {
    throw new RpcError("permission_denied", `${method}: only this computer itself can do that`);
  };
  if (ONLY_HERE.test(method)) refuse();
  if (method === "remote.access" && ACCESS_SWITCHES.some((k) => p[k] !== undefined)) refuse();
  if (method === "spaces.update") {
    const patch = p.patch;
    if (!patch || typeof patch !== "object") throw new RpcError("invalid_params", "patch required");
    if (Object.keys(patch).some((k) => !SPACE_PATCH_ALLOW.has(k))) refuse();
  }
  // Conversations from anywhere on this machine, or pulled out of another Space (and its folder).
  if ((method === "agents.searchSessions" || method === "agents.importSession") && p.scope === "all") refuse();
  if (method === "agents.importSession" && p.moveHere === true) refuse();
  const anywhere = FILE_CALL.test(method) && (scopes.includes("pty") || scopes.includes("*"));
  // A message sent into a conversation names the conversation, not its Space; its attachments are held all the same.
  // (`agents.readImage` shows images the agent saw outside the Space, and stays as it was.)
  const conversation = method.startsWith("agents.") && method !== "agents.readImage" ? (p.threadId ?? p.runId) : undefined;
  const spaceId = typeof p.spaceId === "string" && p.spaceId ? p.spaceId : typeof conversation === "string" ? runSpace(ctx, conversation) : undefined;
  if (!anywhere && spaceId) await confineCall(ctx, spaceId, method, p);
}
