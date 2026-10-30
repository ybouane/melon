/**
 * The control-channel hub. In production it is a Durable Object per environment holding the Core's OUTBOUND
 * WebSocket; here we also provide a Node implementation (same protocol) for local dev and integration tests.
 */
import type { Hub } from "./types.js";
import { controlMessage, type AgentMsg, type ServerMsg } from "./control.js";
import { randomId, verifyEd25519 } from "./util.js";

/** Protocol state machine for ONE control connection, independent of the socket implementation. */
export class ControlSession {
  authed = false;
  private nonce = randomId();
  private pending = new Map<string, { resolve: (v: { token: string; expiresAt: number }) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private envId: string, private publicKey: string, private send: (m: ServerMsg) => void, private onSeen: () => void = () => {}) {
    send({ t: "challenge", nonce: this.nonce });
  }

  async onMessage(m: AgentMsg): Promise<void> {
    if (!this.authed) {
      if (m.t === "auth" && m.environmentId === this.envId && m.nonce === this.nonce && (await verifyEd25519(this.publicKey, controlMessage(this.envId, this.nonce), m.signature))) {
        this.authed = true;
        this.send({ t: "ready" });
        this.onSeen();
      } else this.send({ t: "error", message: "authentication failed" });
      return;
    }
    this.onSeen();
    if (m.t === "bootstrap.response") { const p = this.pending.get(m.id); if (p) { clearTimeout(p.timer); this.pending.delete(m.id); p.resolve({ token: m.token, expiresAt: m.expiresAt }); } }
    else if (m.t === "bootstrap.error") { const p = this.pending.get(m.id); if (p) { clearTimeout(p.timer); this.pending.delete(m.id); p.reject(new Error(m.message)); } }
  }

  request(clientPublicKey: string, sub: string, deviceName: string, timeoutMs = 10_000): Promise<{ token: string; expiresAt: number }> {
    if (!this.authed) return Promise.reject(new Error("offline"));
    const id = randomId(12);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("timed out")); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ t: "bootstrap.request", id, clientPublicKey, sub, deviceName });
    });
  }

  close(): void { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("closed")); } this.pending.clear(); this.authed = false; }
}

/** In-process hub for tests: agents attach with a callback instead of a socket. */
export class MemoryHub implements Hub {
  sessions = new Map<string, ControlSession>();
  async isOnline(id: string) { return !!this.sessions.get(id)?.authed; }
  async requestBootstrap(id: string, r: { clientPublicKey: string; sub: string; deviceName: string }) {
    const s = this.sessions.get(id);
    if (!s) throw new Error("offline");
    return s.request(r.clientPublicKey, r.sub, r.deviceName);
  }
  async disconnect(id: string) { this.sessions.get(id)?.close(); this.sessions.delete(id); }
}
