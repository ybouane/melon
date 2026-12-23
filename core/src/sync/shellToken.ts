/**
 * The secret between the shell and the Core it launched. The local socket can't tell who connects, and a request
 * without a page origin is the shell's own (everything allowed), so every request must carry this. It comes on stdin,
 * never in the environment or the arguments, where other programs could read it. No shell (development, tests, a
 * Melon Server): no token.
 */
import type { Readable } from "node:stream";

export function readShellToken(input: Readable = process.stdin, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (env.MELON_SOCK_TOKEN_STDIN !== "1") return Promise.resolve(undefined);
  delete env.MELON_SOCK_TOKEN_STDIN; // nothing the Core starts is launched by a shell
  return new Promise((resolve, reject) => {
    let text = "";
    const fail = (): void => done(new Error("the shell sent no socket token"));
    const timer = setTimeout(fail, 10_000);
    const done = (error: Error | null, token?: string): void => {
      clearTimeout(timer);
      input.off("data", onData).off("end", fail).off("error", fail);
      input.pause();
      if (error) reject(error);
      else resolve(token);
    };
    const onData = (chunk: Buffer | string): void => {
      text += String(chunk);
      const end = text.indexOf("\n");
      if (end < 0) return;
      const token = text.slice(0, end).trim();
      if (token.length < 32) fail();
      else done(null, token);
    };
    input.on("data", onData).on("end", fail).on("error", fail);
  });
}
