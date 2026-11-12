import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  allowSshPrompt,
  answerSshPassword,
  forgetSshSecret,
  hasSshSecret,
  passwordWouldHelp,
  setSshPrompter,
  setSshSecret,
  sshAuthArgs,
  sshEnv,
  withSshPassword,
} from "../src/remote/sshAuth.js";

const refused = "user@h: Permission denied (publickey,password).";

test("ssh auth: a password only helps when the host offers password or keyboard-interactive", () => {
  assert.equal(passwordWouldHelp(refused), true);
  assert.equal(passwordWouldHelp("Permission denied (publickey,keyboard-interactive)."), true);
  assert.equal(passwordWouldHelp("Permission denied (publickey)."), false);
  assert.equal(passwordWouldHelp("Connection refused"), false);
});

test("ssh auth: signed-in hosts get the askpass helper; others stay in BatchMode", () => {
  forgetSshSecret("a");
  assert.deepEqual(sshAuthArgs("a"), ["-o", "BatchMode=yes"]);
  assert.equal(sshEnv("a", { HOME: "/x" }).SSH_ASKPASS, undefined);
  setSshSecret("a", "pw");
  assert.ok(sshAuthArgs("a").includes("BatchMode=no"));
  assert.ok(sshAuthArgs("a").includes("NumberOfPasswordPrompts=1"));
  const env = sshEnv("a", { HOME: "/x" });
  assert.equal(env.MELON_SSH_SECRET, "pw");
  assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
  forgetSshSecret("a");
});

test("ssh auth: the helper answers password prompts, says no to host-key questions, skips key passphrases", () => {
  setSshSecret("h", "s3cr3t 'quoted'");
  const env = sshEnv("h", { PATH: process.env.PATH });
  const ask = (prompt: string): string | null => {
    try {
      return execFileSync(env.SSH_ASKPASS!, [prompt], { env, encoding: "utf8" });
    } catch {
      return null;
    }
  };
  assert.equal(ask("user@h's password: "), "s3cr3t 'quoted'\n");
  assert.equal(ask("Verification code: "), "s3cr3t 'quoted'\n");
  assert.equal(ask("Are you sure you want to continue connecting (yes/no/[fingerprint])? "), "no\n");
  assert.equal(ask("Enter passphrase for key '/x/id_ed25519': "), null);
  forgetSshSecret("h");
});

test("ssh auth: a refusal asks once, retries with the answer and keeps it; a cancel is not asked again", async () => {
  const asked: string[] = [];
  setSshPrompter((req) => {
    asked.push(req.host);
    setImmediate(() => answerSshPassword(req.requestId, req.host === "good" ? "pw" : null));
  });
  let calls = 0;
  const op = async () => {
    calls++;
    return hasSshSecret("good") ? { code: 0, stderr: "" } : { code: 255, stderr: refused };
  };
  const r = await withSshPassword("good", op, (x) => (x.code === 255 ? x.stderr : null));
  assert.equal(r.code, 0);
  assert.equal(calls, 2);
  assert.equal(hasSshSecret("good"), true);

  const op2 = async () => ({ code: 255, stderr: refused });
  await withSshPassword("bad", op2, (x) => x.stderr);
  await withSshPassword("bad", op2, (x) => x.stderr);
  assert.deepEqual(asked, ["good", "bad"]); // the cancelled host isn't prompted on the second try
  allowSshPrompt("bad");
  await withSshPassword("bad", op2, (x) => x.stderr);
  assert.deepEqual(asked, ["good", "bad", "bad"]);
  setSshPrompter(null);
  forgetSshSecret("good");
});

test("ssh auth: a wrong stored password is dropped and asked again, at most twice", async () => {
  const answers = ["wrong", "still-wrong"];
  let prompts = 0;
  setSshPrompter((req) => {
    prompts++;
    setImmediate(() => answerSshPassword(req.requestId, answers.shift() ?? null));
  });
  setSshSecret("w", "stale");
  const op = async () => ({ code: 255, stderr: refused });
  await withSshPassword("w", op, (x) => x.stderr);
  assert.equal(prompts, 2);
  assert.equal(hasSshSecret("w"), false);
  setSshPrompter(null);
  allowSshPrompt("w");
});

test("ssh auth: sshExec asks for the password when ssh is refused, and the real ssh process answers from askpass", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sshExec } = await import("../src/remote/ssh.js");
  const dir = await mkdtemp(join(tmpdir(), "melon-fakessh-"));
  const fake = join(dir, "ssh");
  // Refuses in BatchMode; otherwise asks its askpass helper and accepts only "pw-123".
  await writeFile(
    fake,
    `#!/bin/sh
for a in "$@"; do [ "$a" = "BatchMode=yes" ] && { echo "u@h: Permission denied (publickey,password)." >&2; exit 255; }; done
pw=$("$SSH_ASKPASS" "u@h's password: ") || exit 255
[ "$pw" = "pw-123" ] || { echo "u@h: Permission denied (publickey,password)." >&2; exit 255; }
echo ran
`,
    { mode: 0o755 },
  );
  const prev = process.env.MELON_SSH_BIN;
  process.env.MELON_SSH_BIN = fake;
  let prompts = 0;
  setSshPrompter((req) => {
    prompts++;
    setImmediate(() => answerSshPassword(req.requestId, "pw-123"));
  });
  try {
    const quiet = await sshExec("fakehost", "true", {});
    assert.equal(quiet.code, 255); // no prompt unless the caller allows one
    const r = await sshExec("fakehost", "true", { promptPassword: true });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "ran");
    assert.equal(prompts, 1);
    // Signed in now: later calls use the stored password without asking.
    assert.equal((await sshExec("fakehost", "true", {})).code, 0);
    assert.equal(prompts, 1);
  } finally {
    if (prev === undefined) delete process.env.MELON_SSH_BIN;
    else process.env.MELON_SSH_BIN = prev;
    setSshPrompter(null);
    forgetSshSecret("fakehost");
  }
});
