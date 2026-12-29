import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { Card, Field, Line, Popup, Row, Section, SoftButton } from "./settingsKit.js";
import { t } from "@melon/i18n";

/**
 * Settings ▸ Agents, as on macOS (AgentsSettings.swift): Melon's MCP server. How to connect Claude Code / Codex to it,
 * the MCP clients that may manage Melon's agents (and at what access), and — since Windows has no approval card for it
 * yet — a bridge's first-run request to be allowed. Approvals are never answered over MCP: they stay with the person.
 */
interface McpClient {
  clientId: string;
  label: string;
  kind: string;
  access: string;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}
interface McpPairing {
  pairingId: string;
  label: string;
  cwd?: string;
  requestedAt: number;
  expiresAt: number;
}
interface McpConnectInfo {
  command?: string[] | null;
  claudeCode?: string | null;
  codexToml?: string | null;
}

/** The access levels, lowest first (core/src/capabilities.ts MCP_ACCESS_LEVELS). */
const ACCESS = [
  { id: "read-only", title: t("Read only"), detail: t("Lists, reads and waits on sessions. Changes nothing.") },
  { id: "approval-required", title: t("Ask first"), detail: t("Also starts and messages sessions that ask you before they act.") },
  { id: "auto-accept-edits", title: t("Accept edits"), detail: t("Also sessions that edit files without asking.") },
  { id: "auto", title: t("Auto"), detail: t("Also sessions in Auto mode.") },
  { id: "full-access", title: t("Full access"), detail: t("Any session, including Full access ones.") },
] as const;
type Access = (typeof ACCESS)[number]["id"];
const accessTitle = (id: string) => ACCESS.find((a) => a.id === id)?.title ?? id;

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? t("just now") : m < 60 ? t("{m} min ago", { m }) : m < 1440 ? t("{value} h ago", { value: Math.round(m / 60) }) : t("{value} d ago", { value: Math.round(m / 1440) });
};

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
}

export function AgentsPane({ host }: { host: Host }) {
  const [info, setInfo] = useState<McpConnectInfo | null>(null);
  const [clients, setClients] = useState<McpClient[]>([]);
  const [pairings, setPairings] = useState<McpPairing[]>([]);
  const [newLabel, setNewLabel] = useState("");
  const [newAccess, setNewAccess] = useState<Access>("approval-required");
  const [pairAccess, setPairAccess] = useState<Record<string, Access>>({});
  const [issued, setIssued] = useState<{ label: string; token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [i, list, pending] = await Promise.all([
      callCore<McpConnectInfo>(host, "agentMcp.connectInfo", {}, 5000).catch(() => undefined),
      callCore<McpClient[]>(host, "agentMcp.clients", {}, 5000).catch(() => undefined),
      callCore<McpPairing[]>(host, "agentMcp.pairings", {}, 5000).catch(() => undefined),
    ]);
    if (i) setInfo(i);
    if (list) setClients(list);
    if (pending) setPairings(pending.filter((p) => p.expiresAt > Date.now()));
  }, [host]);
  // The Core's events don't reach this page, so it asks again while it's open (a bridge waiting to be allowed).
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const copy = (text: string, key: string) => {
    void copyText(text).then(() => {
      setCopied(key);
      setTimeout(() => setCopied((now) => (now === key ? null : now)), 1500);
    });
  };
  const call = async (method: `agentMcp.${string}`, params: object) => {
    try {
      const result = await callCore<unknown>(host, method, params, 8000);
      setError(null);
      await refresh();
      return result;
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    }
  };
  const add = async () => {
    const label = newLabel.trim();
    if (!label) return;
    const r = (await call("agentMcp.addClient", { label, access: newAccess })) as { client: McpClient; token: string } | undefined;
    if (r) {
      setIssued({ label: r.client.label, token: r.token });
      setNewLabel("");
    }
  };

  const external = clients.filter((c) => c.kind === "external" && !c.revokedAt);
  const command = (title: string, key: string, icon: "terminal" | "chevron.left.forwardslash.chevron.right", text: string | null | undefined) => (
    <Row icon={icon} title={title} detail={text ? <span className="sd-command">{text}</span> : t("Melon couldn't find its MCP bridge in this build.")}>
      {text && <SoftButton onClick={() => copy(text, key)}>{copied === key ? t("Copied") : t("Copy")}</SoftButton>}
    </Row>
  );
  return (
    <>
      <p className="sd-lead">{t("Agents can manage Melon's agent sessions over MCP: list and read them, start one, send it a message, wait for it. Melon's own agents can already; connect Claude Code or Codex in a terminal with the command below.")}</p>
      <Section
        title={t("Connect Claude Code or Codex")}
        footer={t("The first time it runs, Melon asks you which access to give it. Codex: add the block to ~/.codex/config.toml.")}
      >
        <Card>
          {command("Claude Code", "claude", "terminal", info?.claudeCode)}
          {command("Codex", "codex", "chevron.left.forwardslash.chevron.right", info?.codexToml)}
        </Card>
      </Section>
      <Section
        title={t("MCP clients")}
        footer={t("Any program running as you can reach Melon's socket: an access level says what a client may do, it isn't a wall against your own programs. Approvals are never answered over MCP; they always wait for you.")}
      >
        <Card>
          {pairings.map((p) => {
            const access = pairAccess[p.pairingId] ?? "approval-required";
            return (
              <Row
                key={p.pairingId}
                icon="sparkles"
                iconColor="#C7A0F0"
                title={t("{label} wants to manage Melon's agents", { label: p.label })}
                detail={`${p.cwd ? `${p.cwd} · ` : ""}${ACCESS.find((a) => a.id === access)!.detail} ${t("If you didn't just start an agent that uses Melon, decline.")}`}
              >
                <span className="sd-inlinefields">
                  <Popup<Access> label={t("Access")} options={ACCESS} value={access} set={(a) => setPairAccess((now) => ({ ...now, [p.pairingId]: a }))} />
                  <SoftButton onClick={() => void call("agentMcp.answerPairing", { pairingId: p.pairingId, approve: false })}>{t("Decline")}</SoftButton>
                  <SoftButton prominent onClick={() => void call("agentMcp.answerPairing", { pairingId: p.pairingId, approve: true, access })}>{t("Allow")}</SoftButton>
                </span>
              </Row>
            );
          })}
          {external.length === 0 && pairings.length === 0 && <Row icon="person.badge.key" title={t("No clients yet")} detail={t("Clients you allow or add appear here.")} />}
          {external.map((c) => (
            <Row key={c.clientId} icon="person.badge.key" title={c.label} detail={`${accessTitle(c.access)} · ${c.lastUsedAt ? t("last used {ago}", { ago: ago(c.lastUsedAt) }) : t("not used yet")}`}>
              <SoftButton destructive onClick={() => void call("agentMcp.revoke", { clientId: c.clientId })}>{t("Remove")}</SoftButton>
            </Row>
          ))}
          <Row icon="plus" title={t("Add a client")} detail={ACCESS.find((a) => a.id === newAccess)!.detail}>
            <span className="sd-inlinefields">
              <Field value={newLabel} set={setNewLabel} placeholder={t("Name")} width={140} />
              <Popup<Access> label={t("Access")} options={ACCESS} value={newAccess} set={setNewAccess} />
              <SoftButton prominent disabled={!newLabel.trim()} onClick={() => void add()}>{t("Add")}</SoftButton>
            </span>
          </Row>
        </Card>
        {issued && (
          <div className="sd-token">
            <header>
              <span>{t("Token for {label}", { label: issued.label })}</span>
              <span className="sd-grow" />
              <SoftButton onClick={() => copy(issued.token, "token")}>{copied === "token" ? t("Copied") : t("Copy")}</SoftButton>
              <SoftButton onClick={() => setIssued(null)}>{t("Done")}</SoftButton>
            </header>
            <code>{issued.token}</code>
            <p>{t("Shown once. Give it to the client as MELON_MCP_TOKEN in the environment of melon-mcp.")}</p>
          </div>
        )}
        {error && (
          <p className="sd-error">
            <Line name="exclamationmark.triangle.fill" size={12} /> {error}
          </p>
        )}
      </Section>
    </>
  );
}
