/**
 * What every call's parameters must look like before a handler sees them. The types in @melon/rpc-protocol say this to the
 * compiler only: what arrives over a socket can be anything. Checked in one place for the names nearly every method
 * shares, because they become paths, arguments of programs and database keys; what is particular to a method is checked there.
 */
import { RpcError } from "@melon/rpc-protocol";

const IDS = ["spaceId", "runId", "threadId", "id", "sid"] as const;
const PATHS = ["path", "dir", "repo", "from", "to", "cwd", "forPage", "host"] as const;
const MAX_ID = 1024;
const MAX_PATH = 32 * 1024;
const MAX_PATHS = 200_000;

export function checkParams(method: string, params: unknown): void {
  if (params === undefined || params === null) return;
  const bad = (what: string): never => {
    throw new RpcError("invalid_params", `${method}: ${what}`);
  };
  if (typeof params !== "object" || Array.isArray(params)) bad("parameters must be an object");
  const p = params as Record<string, unknown>;
  const text = (name: string, v: unknown, max: number): void => {
    if (v === undefined || v === null) return;
    if (typeof v !== "string") bad(`${name} must be text`);
    else if (v.length > max) bad(`${name} is too long`);
    else if (v.includes("\0")) bad(`${name} can't contain a NUL character`);
  };
  for (const k of IDS) text(k, p[k], MAX_ID);
  for (const k of PATHS) text(k, p[k], MAX_PATH);
  if (p.paths !== undefined && p.paths !== null) {
    if (!Array.isArray(p.paths)) return bad("paths must be a list");
    if (p.paths.length > MAX_PATHS) bad("too many paths");
    for (const one of p.paths) {
      if (typeof one !== "string") bad("paths must be a list of text");
      text("paths", one, MAX_PATH);
    }
  }
}
