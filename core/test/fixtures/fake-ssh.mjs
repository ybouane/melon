#!/usr/bin/env node
// A stand-in for the OpenSSH client used by the integration tests. It speaks just enough of ssh's CLI:
//   ssh [opts] HOST CMD...          -> runs CMD in a shell with HOME=$FAKE_REMOTE_HOME (the "remote" machine)
//   ssh [opts] -N -L a:p:h:q HOST   -> a real TCP forwarder 127.0.0.1:p -> 127.0.0.1:q that lives until killed
//   ssh -G HOST                     -> resolved-config dump
// Hosts named "badhost" / "hostkey" / "denied" fail the way real ssh does, so error classification is exercised.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import net from "node:net";

const argv = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(o) + "\n"); };
let i = 0, tunnel = null, N = false, G = false;
for (; i < argv.length; ) {
  const a = argv[i];
  if (a === "-o") { i += 2; continue; }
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
