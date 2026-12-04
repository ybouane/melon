/**
 * A stand-in Core for the fixture page: answers `/__melon/rpc` from a scene and keeps a `/__melon/events` downlink
 * open that `window.__melonMock.emit(event, payload)` writes frames to. No Core, no network: the real pane, the real
 * client, mocked transport.
 */
import type { PlatformInfo } from "@melon/types";
import { RUN, SPACE, type Scene } from "./scenes.js";

const platforms: PlatformInfo[] = [
  {
    id: "claude",
    label: "Claude Code",
    available: true,
    auth: "oauth",
    contextWindow: 200_000,
    models: [
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        harness: "claude",
        available: true,
        efforts: ["low", "medium", "high", "max"],
      },
      {
        id: "claude-sonnet-5",
        label: "Sonnet 5",
        harness: "claude",
        available: true,
        efforts: ["low", "medium", "high", "max"],
      },
    ],
    health: {
      status: "ready",
      installed: true,
      auth: "authenticated",
      checkedAt: 0,
      slashCommands: [{ name: "release-notes", description: "Draft release notes" }],
    },
    planLimits: [
      { window: "five_hour", used: 0.42, status: "allowed", at: Date.now() - 12 * 60_000, resetsAt: Date.now() + 2 * 3_600_000 },
      { window: "seven_day", used: 0.18, status: "allowed", at: Date.now() - 12 * 60_000, resetsAt: Date.now() + 4 * 86_400_000 },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    available: true,
    auth: "oauth",
    models: [{ id: "gpt-6-codex", label: "GPT-6 Codex", harness: "codex", available: true }],
  },
];

/** A stand-in image (SVG) for `path`: a gradient card with the file's name. */
function fixtureImage(path: string): string {
  const name = path.split("/").pop() ?? path;
  const hue = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},70%,45%)"/></linearGradient></defs><rect width="640" height="400" fill="url(#g)"/><text x="32" y="368" font-family="-apple-system,Helvetica" font-size="30" fill="white">${name}</text></svg>`;
}

export function installMockCore(sc: Scene): void {
  const enc = new TextEncoder();
  let push: ((line: string) => void) | null = null;
  const pending: string[] = [];
  const emit = (event: string, payload: unknown): void => {
    const line = JSON.stringify({ t: "evt", event, payload }) + "\n";
    if (push) push(line);
    else pending.push(line);
  };
  (window as unknown as { __melonMock: unknown }).__melonMock = { emit };

  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
    // A usage refresh asks the provider (a short wait), which reports a little more used, as of now.
    "agents.platforms": (p) =>
      p.refreshUsage
        ? new Promise((r) =>
            setTimeout(() => {
              for (const x of platforms) x.planLimits = x.planLimits?.map((l) => ({ ...l, used: Math.min(1, l.used + 0.03), at: Date.now() }));
              r(platforms);
            }, 900),
          )
        : platforms,
    "agents.detectModels": () => platforms[0]!.models,
    "agents.list": () => [sc.run],
    "agents.events": () =>
      sc.legacyEvents
        ? {
            events: sc.legacyEvents.map((event, i) => ({ seq: i + 1, ts: event.at ?? 0, event })),
            headSeq: sc.legacyEvents.length,
          }
        : { events: [], headSeq: 0 },
    "agents.history": () => [],
    "agents.searchSessions": () => ({ sessions: sc.sessions ?? [], hasMore: false, matched: sc.sessions?.length ?? 0, complete: true }),
    "agents.nativeSessions": () => [],
    "agents.authStatus": () => ({ installed: true, signedIn: true }),
    "git.status": () => ({
      branch: "fix/login-limit",
      ahead: 1,
      files: [
        { path: "src/auth/form.ts", index: " ", worktree: "M" },
        { path: "src/auth/form.test.ts", index: "?", worktree: "?" },
      ],
    }),
    "search.files": (p) =>
      ["src/auth/form.ts", "src/auth/form.test.ts", "src/server/limit.ts"].filter((f) =>
        f.includes(String(p.query ?? "")),
      ),
    "secrets.list": () => ({ names: [] }),
    "agents.commandOutput": () => ({ text: "", seq: 0 }),
    // Images for the image scene: a coloured card with the file's name, drawn here.
    "agents.media": (p) => ({ dataUrl: `data:image/svg+xml;base64,${btoa(fixtureImage(String(p.ref)))}` }),
    "agents.readImage": (p) => ({ dataUrl: `data:image/svg+xml;base64,${btoa(fixtureImage(String(p.path)))}` }),
  };
  if (sc.v2 && sc.snapshot) handlers["agents.subscribe"] = () => sc.snapshot;
  // Shared drafts (compare-and-set, as the Core does) and new-thread defaults.
  let draft = sc.sharedDraft ?? null;
  handlers["agents.draft"] = () => (draft?.text ? draft : null);
  handlers["agents.setDraft"] = (p) => {
    const text = String(p.text ?? "");
    const rev = draft?.rev ?? 0;
    if (p.baseRev !== rev && !(p.baseRev === 0 && !draft?.text)) return { conflict: true, current: draft };
    if (draft?.text === text) return { rev };
    draft = { text, rev: rev + 1, deviceId: String(p.deviceId ?? "") };
    setTimeout(() => emit("agent.draft", { threadId: RUN, ...draft, updatedAt: Date.now() }), 0);
    return { rev: draft.rev };
  };
  handlers["agents.defaults"] = () => ({ claude: { model: "claude-sonnet-5", effort: "medium" } });
  // A long thread: pages of 10 turns before the cursor turn, after a short wait (the skeleton shows meanwhile).
  const hist = sc.history;
  if (hist) {
    const page = (before: string): unknown => {
      const at = hist.turns.findIndex((t) => `t${t.turnId}` === before);
      const from = Math.max(0, at - 10);
      const turns = hist.turns.slice(from, at);
      const ids = new Set(turns.map((t) => t.turnId));
      return { turns, items: hist.items.filter((i) => ids.has(i.turnId)), requests: [], cursor: from > 0 ? `t${hist.turns[from]!.turnId}` : null };
    };
    handlers["agents.historyPage"] = (p) => new Promise((r) => setTimeout(() => r(page(String(p.before ?? ""))), 450));
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/__melon/rpc")) {
      const { method, params } = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: Record<string, unknown>;
      };
      const h = handlers[method];
      const body = h
        ? { ok: true, result: (await h(params ?? {})) ?? null }
        : method.startsWith("agents.") && sc.v2
          ? { ok: true, result: null }
          : { ok: false, error: { message: `no handler for method ${method}` } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }
    if (url.includes("/__melon/events")) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (line) => controller.enqueue(enc.encode(line));
          for (const l of pending.splice(0)) push(l);
        },
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
    }
    if (url.includes("/__melon/stream")) return new Response("{}");
    return realFetch(input, init);
  };
  void RUN;
  void SPACE;
}
