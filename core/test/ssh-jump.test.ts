/** Passwords through a jump host: each server on the way gets only its own, driven by a fake `ssh` binary. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forgetSshSecret, setSshPrompter, answerSshPassword, sshEnv, withSshPassword } from "../src/remote/sshAuth.js";

const dir = mkdtempSync(join(tmpdir(), "melon-fakessh-jump-"));
const bin = join(dir, "ssh");
writeFileSync(
  bin,
  `#!/bin/sh
case "$*" in
  *bastion*) printf 'user ops\\nhostname bastion.example\\n' ;;
  *) printf 'user me\\nhostname target.example\\nproxyjump bastion\\n' ;;
esac
`,
);
chmodSync(bin, 0o755);
process.env.MELON_SSH_BIN = bin;

/** What the helper answers to a prompt in `env`, or null when it refuses. */
const ask = (env: NodeJS.ProcessEnv, prompt: string): string | null => {
  try {
    return execFileSync(env.SSH_ASKPASS!, [prompt], { env, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

test("a jump host and the destination are each asked for, and each gets only its own password", { skip: process.platform === "win32" }, async () => {
  const passwords: Record<string, string> = { bastion: "jump $(pw) 'x'", target: "dest-pw" };
  const asked: string[] = [];
  setSshPrompter((req) => {
    asked.push(req.host);
    setImmediate(() => answerSshPassword(req.requestId, passwords[req.host]!));
  });
  // The pretend connection: the jump host is checked first, then the destination.
  const connect = async (): Promise<string> => {
    const env = sshEnv("target");
    if (!env.SSH_ASKPASS || ask(env, "ops@bastion.example's password: ") !== passwords.bastion)
      return "ops@bastion.example: Permission denied (publickey,password).";
    if (ask(env, "me@target.example's password: ") !== passwords.target)
      return "me@target.example: Permission denied (publickey,password).";
    return "";
  };
  const result = await withSshPassword("target", connect, (stderr) => stderr || null);
  assert.equal(result, "");
  assert.deepEqual(asked, ["bastion", "target"]);
  // Neither password answers for anyone else.
  assert.equal(ask(sshEnv("target"), "someone@elsewhere's password: "), null);
  forgetSshSecret("target");
  assert.equal(ask(sshEnv("target"), "me@target.example's password: "), null);
  setSshPrompter(null);
  forgetSshSecret("bastion");
});
