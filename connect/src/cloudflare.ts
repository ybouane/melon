/** Cloudflare API client for managed tunnels + DNS. All calls are idempotent where the API allows it. */
import type { CloudflareApi } from "./types.js";

export class HttpCloudflareApi implements CloudflareApi {
  constructor(private o: { accountId: string; zoneId: string; apiToken: string; fetch?: typeof fetch; base?: string }) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const f = this.o.fetch ?? fetch;
    const r = await f(`${this.o.base ?? "https://api.cloudflare.com/client/v4"}${path}`, {
      method, headers: { authorization: `Bearer ${this.o.apiToken}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message: string }[] };
    if (!r.ok || j.success === false) throw new Error(`cloudflare ${method} ${path}: ${j.errors?.map((e) => e.message).join("; ") || r.status}`);
    return j.result as T;
  }

  async createTunnel(name: string): Promise<{ id: string; token: string }> {
    // config_src=cloudflare: the ingress rules live in Cloudflare (we set them below), so the host only needs the token.
    const t = await this.call<{ id: string; token?: string }>("POST", `/accounts/${this.o.accountId}/cfd_tunnel`, { name, config_src: "cloudflare" });
    return { id: t.id, token: t.token ?? (await this.tunnelToken(t.id)) ?? "" };
  }
  tunnelToken(id: string): Promise<string | null> {
    return this.call<string>("GET", `/accounts/${this.o.accountId}/cfd_tunnel/${id}/token`).catch(() => null);
  }
  async configureTunnel(id: string, hostname: string, localPort: number): Promise<void> {
    await this.call("PUT", `/accounts/${this.o.accountId}/cfd_tunnel/${id}/configurations`, {
      config: { ingress: [{ hostname, service: `http://127.0.0.1:${localPort}` }, { service: "http_status:404" }] },
    });
  }
  async deleteTunnel(id: string): Promise<void> {
    await this.call("DELETE", `/accounts/${this.o.accountId}/cfd_tunnel/${id}/connections`).catch(() => {}); // drop live connectors first
    await this.call("DELETE", `/accounts/${this.o.accountId}/cfd_tunnel/${id}`);
  }
  async createCname(hostname: string, tunnelId: string): Promise<string> {
    const r = await this.call<{ id: string }>("POST", `/zones/${this.o.zoneId}/dns_records`, { type: "CNAME", name: hostname, content: `${tunnelId}.cfargotunnel.com`, proxied: true });
    return r.id;
  }
  async deleteDns(recordId: string): Promise<void> { await this.call("DELETE", `/zones/${this.o.zoneId}/dns_records/${recordId}`); }
  async listTunnels(): Promise<{ id: string; name: string; createdAt: number }[]> {
    const r = await this.call<{ id: string; name: string; created_at: string; deleted_at?: string | null }[]>("GET", `/accounts/${this.o.accountId}/cfd_tunnel?is_deleted=false&name_prefix=melon-&per_page=100`);
    return r.filter((t) => !t.deleted_at).map((t) => ({ id: t.id, name: t.name, createdAt: Date.parse(t.created_at) }));
  }
}
