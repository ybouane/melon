#!/usr/bin/env node
// A stand-in for the OpenSSH client used by the integration tests. It speaks just enough of ssh's CLI:
//   ssh [opts] HOST CMD...          -> runs CMD in a shell with HOME=$FAKE_REMOTE_HOME (the "remote" machine)
//   ssh [opts] -N -L a:p:h:q HOST   -> a real TCP forwarder 127.0.0.1:p -> 127.0.0.1:q that lives until killed
//   ssh -G HOST                     -> resolved-config dump
// Hosts named "badhost" / "hostkey" / "denied" fail the way real ssh does, so error classification is exercised.
// FAKE_SSH_PASSWORD=<pw>: the host takes only that password (no key): BatchMode refuses at once, otherwise the askpass
// helper is asked (each ask is logged as `auth: "password"`), as with a real password-only host.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import net from "node:net";

const argv = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(o) + "\n"); };
let i = 0, tunnel = null, N = false, G = false;
const opts = [];
for (; i < argv.length; ) {
  const a = argv[i];
  if (a === "-o") { opts.push(argv[i + 1]); i += 2; continue; }
  if (a === "-N") { N = true; i++; continue; }
  if (a === "-G") { G = true; i++; continue; }
  if (a === "-L") { tunnel = argv[i + 1]; i += 2; continue; }
  if (a === "-V") { console.error("OpenSSH_fake"); process.exit(0); }
  break;
}
const host = argv[i];
const cmd = argv.slice(i + 1).join(" ");
log({ kind: tunnel ? "tunnel" : G ? "G" : "exec", host, cmd, pid: process.pid });

if (host === "badhost") { console.error(`ssh: Could not resolve hostname ${host}: nodename nor servname provided`); process.exit(255); }
if (host === "hostkey") { console.error("Host key verification failed."); process.exit(255); }
if (host === "denied") { console.error(`${host}: Permission denied (publickey).`); process.exit(255); }
if (G) { console.log(`hostname ${host}\nport 22\nuser tester\nproxyjump none`); process.exit(0); }

const wantPw = process.env.FAKE_SSH_PASSWORD;
if (wantPw) {
  const refuse = (why) => { log({ kind: "auth", host, auth: why, cmd }); console.error(`tester@${host}: Permission denied (publickey,password).`); process.exit(255); };
  if (opts.includes("BatchMode=yes") || !process.env.SSH_ASKPASS) refuse("batch");
  const r = spawnSync(process.env.SSH_ASKPASS, [`tester@${host}'s password: `], { encoding: "utf8", env: process.env });
  log({ kind: "auth", host, auth: "password", cmd });
  if (r.status !== 0 || r.stdout.replace(/\n$/, "") !== wantPw) refuse("wrong");
}

if (N && tunnel) {
  const [, lport, , rport] = tunnel.split(":");
  const srv = net.createServer((c) => {
    const up = net.connect({ host: "127.0.0.1", port: Number(rport) });
    c.pipe(up); up.pipe(c);
    c.on("error", () => up.destroy()); up.on("error", () => c.destroy());
    c.on("close", () => up.destroy()); up.on("close", () => c.destroy());
  });
  srv.listen(Number(lport), "127.0.0.1");
  if (process.env.FAKE_SSH_PIDS) appendFileSync(process.env.FAKE_SSH_PIDS, process.pid + "\n");
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1 << 30);
} else {
  const p = spawn("sh", ["-c", cmd], { stdio: "inherit", env: { ...process.env, HOME: process.env.FAKE_REMOTE_HOME } });
  p.on("close", (code) => process.exit(code ?? 1));
}
