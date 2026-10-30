/** Serve the control-plane app from plain Node (local development, self-hosting, and integration tests). */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { WebSocketServer } from "ws";
import type { createApp } from "./app.js";
import { ControlSession, MemoryHub } from "./hub.js";
import type { AgentMsg } from "./control.js";
import type { Store } from "./types.js";

export async function serveNode(app: ReturnType<typeof createApp>, o: { store: Store; hub: MemoryHub; port?: number; host?: string }): Promise<{ server: Server; port: number; url: string; close(): Promise<void> }> {
  const wss = new WebSocketServer({ noServer: true });
  const toRequest = async (req: IncomingMessage): Promise<Request> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
    return new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body });
  };
  const server = createServer(async (req, res) => {
    const r = await app.fetch(await toRequest(req));
    const h: Record<string, string> = {};
    r.headers.forEach((v, k) => (h[k] = v));
    res.writeHead(r.status, h);
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  server.on("upgrade", async (req, socket, head) => {
    const m = /^\/v1\/environments\/([^/]+)\/control/.exec(req.url ?? "");
    const env = m ? await o.store.getEnvironment(decodeURIComponent(m[1]!)) : null;
    if (!m || !env || env.revokedAt) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new ControlSession(env.id, env.publicKey, (msg) => ws.send(JSON.stringify(msg)), () => void o.store.getEnvironment(env.id).then((cur) => cur && o.store.putEnvironment({ ...cur, lastSeenAt: Date.now() })));
      o.hub.sessions.get(env.id)?.close();
      o.hub.sessions.set(env.id, session);
      ws.on("message", (d) => { try { void session.onMessage(JSON.parse(d.toString()) as AgentMsg); } catch { /* ignore */ } });
      ws.on("close", () => { if (o.hub.sessions.get(env.id) === session) { session.close(); o.hub.sessions.delete(env.id); } });
    });
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, port, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { wss.clients.forEach((c) => c.close()); server.close(() => r()); server.closeAllConnections?.(); }) };
}
