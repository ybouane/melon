/**
 * Durable Object: one per environment, holding the Core's outbound control WebSocket (Cloudflare Workers runtime).
 * Not used by the Node tests (they use MemoryHub / the Node adapter, which share ControlSession).
 */
import { ControlSession } from "./hub.js";
import type { AgentMsg } from "./control.js";
import type { D1Database } from "./types.js";
import { D1Store } from "./store.js";

declare const WebSocketPair: new () => { 0: WebSocketLike; 1: WebSocketLike };
interface WebSocketLike { accept(): void; send(s: string): void; close(code?: number, reason?: string): void; addEventListener(t: string, cb: (e: { data?: unknown }) => void): void }

export class EnvironmentHub {
  private session: ControlSession | null = null;
  private socket: WebSocketLike | null = null;
  private lastTouch = 0;
  constructor(_state: unknown, private env: { DB: D1Database }) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const envId = url.searchParams.get("env") ?? "";
    if (url.pathname === "/online") return Response.json({ online: !!this.session?.authed });
    if (url.pathname === "/disconnect") { this.session?.close(); this.socket?.close(4000, "revoked"); this.session = null; return Response.json({ ok: true }); }
    if (url.pathname === "/bootstrap") {
      if (!this.session?.authed) return Response.json({ error: "offline" }, { status: 503 });
      const b = (await req.json()) as { clientPublicKey: string; sub: string; deviceName: string };
      try { return Response.json(await this.session.request(b.clientPublicKey, b.sub, b.deviceName)); }
      catch (e) { return Response.json({ error: (e as Error).message }, { status: 504 }); }
    }
    if (url.pathname === "/control") {
      const publicKey = url.searchParams.get("pk") ?? "";
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      server.accept();
      this.session?.close();
      this.socket?.close(1000, "replaced");
      this.socket = server;
      const store = new D1Store(this.env.DB);
      const session = new ControlSession(envId, publicKey, (m) => server.send(JSON.stringify(m)), () => {
        const t = Date.now();
        if (t - this.lastTouch > 60_000) { this.lastTouch = t; void store.getEnvironment(envId).then((e) => e && store.putEnvironment({ ...e, lastSeenAt: t })); }
      });
      this.session = session;
      server.addEventListener("message", (e) => { try { void session.onMessage(JSON.parse(String(e.data)) as AgentMsg); } catch { /* ignore garbage */ } });
      server.addEventListener("close", () => { if (this.session === session) { session.close(); this.session = null; } });
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }
    return new Response("not found", { status: 404 });
  }
}
