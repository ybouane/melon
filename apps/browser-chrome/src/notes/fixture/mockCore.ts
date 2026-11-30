/**
 * A stand-in Core for the notes fixture: the docs/NOTES.md §4 RPCs over an in-memory tree and real Yjs documents,
 * behind the client's own transport (`/__melon/rpc` + the `/__melon/events` downlink). Every connected downlink gets
 * the events, so two panes on one page edit the same note live.
 */
import * as Y from "yjs";
import type { NoteNode } from "@melon/types";
import { fromB64, isEmptyUpdate, toB64 } from "../b64.js";

export interface MockOptions {
  nodes: NoteNode[];
  seeds: Record<string, string>;
  /** Methods that never answer (loading states) or fail (error states). */
  hang?: string[];
  fail?: string[];
  latencyMs?: number;
}

export function installMockCore(opts: MockOptions): {
  emit(event: string, payload: unknown): void;
  log: unknown[];
  /** Each note's last pushed Markdown and its Yjs doc, for checks from a driver. */
  markdown: Map<string, string>;
  docs: Map<string, Y.Doc>;
} {
  const enc = new TextEncoder();
  const downlinks = new Set<(line: string) => void>();
  const log: unknown[] = [];
  const emit = (event: string, payload: unknown): void => {
    const line = JSON.stringify({ t: "evt", event, payload }) + "\n";
    for (const d of downlinks) d(line);
  };
  const nodes = new Map(opts.nodes.map((n) => [n.id, { ...n }]));
  const docs = new Map<string, Y.Doc>();
  const seeds = new Map(Object.entries(opts.seeds));
  const markdown = new Map<string, string>(Object.entries(opts.seeds));
  const docOf = (id: string) => {
    let d = docs.get(id);
    if (!d) docs.set(id, (d = new Y.Doc()));
    return d;
  };
  let seq = 0;
  const newId = () => `n_mock${(++seq).toString().padStart(4, "0")}${Math.random().toString(36).slice(2, 8)}`;
  const changed = (spaceId: string) => setTimeout(() => emit("notes.changed", { spaceId }), 0);
  const childrenOf = (parentId: string | null) =>
    [...nodes.values()].filter((n) => n.parentId === parentId).sort((a, b) => a.order - b.order);

  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
    "spaces.get": (p) => ({ id: p.id, name: "Melon", noteFolders: [], folder: { path: "/Users/me/melon" } }),
    "spaces.list": () => [],
    "fs.tree": (p) =>
      p.dir === "notes"
        ? [
            { name: "Ideas.md", path: "notes/Ideas.md", kind: "file" },
            { name: "Standup.md", path: "notes/Standup.md", kind: "file" },
          ]
        : [],
    "fs.read": (p) => ({ content: `# ${String(p.path).replace(/^notes\/|\.md$/g, "")}\n\nFrom v1.\n` }),
    "notes.tree": (p) => ({ nodes: [...nodes.values()].filter((n) => n.spaceId === p.spaceId) }),
    "notes.create": (p) => {
      const parentId = (p.parentId as string | null) ?? null;
      const sibs = childrenOf(parentId);
      const now = Date.now();
      const node: NoteNode = {
        id: newId(),
        spaceId: String(p.spaceId),
        parentId,
        kind: p.kind as "note" | "folder",
        title: typeof p.title === "string" ? p.title : "Untitled",
        icon: (p.icon as string | null | undefined) ?? null,
        order: (sibs.at(-1)?.order ?? 0) + 1,
        createdAt: now,
        updatedAt: now,
      };
      nodes.set(node.id, node);
      if (typeof p.markdown === "string") {
        seeds.set(node.id, p.markdown);
        markdown.set(node.id, p.markdown);
      }
      changed(node.spaceId);
      return { node };
    },
    "notes.updateNode": (p) => {
      const n = nodes.get(String(p.id));
      if (!n) throw new Error("no such note");
      for (const k of ["title", "icon", "parentId", "order"] as const)
        if (k in p) (n as Record<string, unknown>)[k] = p[k];
      n.updatedAt = Date.now();
      changed(n.spaceId);
      return { node: { ...n } };
    },
    "notes.remove": (p) => {
      const n = nodes.get(String(p.id));
      if (!n) return {};
      const drop = (id: string) => {
        for (const c of childrenOf(id)) drop(c.id);
        nodes.delete(id);
      };
      drop(n.id);
      changed(n.spaceId);
      return {};
    },
    "notes.open": (p) => {
      const id = String(p.id);
      const doc = docOf(id);
      const state = toB64(Y.encodeStateAsUpdate(doc));
      const empty = doc.getXmlFragment("prosemirror").length === 0;
      const seed = empty ? seeds.get(id) : undefined;
      return seed ? { state, seed } : { state };
    },
    "notes.push": (p) => {
      const id = String(p.id);
      const update = String(p.update);
      log.push({
        push: id,
        bytes: update.length,
        markdown: typeof p.markdown === "string",
        empty: isEmptyUpdate(update),
      });
      if (!isEmptyUpdate(update)) {
        Y.applyUpdate(docOf(id), fromB64(update));
        seeds.delete(id);
        setTimeout(() => emit("notes.update", { id, update, clientId: p.clientId }), 0);
      }
      if (typeof p.markdown === "string") markdown.set(id, p.markdown);
      return {};
    },
    "notes.close": () => ({}),
    "notes.markdown": (p) => ({ markdown: markdown.get(String(p.id)) ?? "" }),
    "notes.search": (p) => {
      const q = String(p.q).toLowerCase();
      const hits = [...nodes.values()]
        .filter((n) => n.kind === "note")
        .flatMap((n) => {
          const md = markdown.get(n.id) ?? "";
          const inTitle = n.title.toLowerCase().includes(q);
          const at = md.toLowerCase().indexOf(q);
          if (!inTitle && at < 0) return [];
          const snippet =
            at < 0
              ? ""
              : md
                  .slice(Math.max(0, at - 30), at + 70)
                  .replace(/\s+/g, " ")
                  .trim();
          return [{ id: n.id, title: n.title, icon: n.icon, snippet }];
        });
      return { hits };
    },
  };

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/__melon/rpc")) {
      const { method, params } = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: Record<string, unknown>;
      };
      if (opts.hang?.includes(method)) return new Promise(() => {});
      if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
      const h = handlers[method];
      let body: unknown;
      if (opts.fail?.includes(method)) body = { ok: false, error: { message: "The Core didn't answer (fixture)." } };
      else if (!h) body = { ok: false, error: { message: `no handler for method ${method}` } };
      else {
        try {
          body = { ok: true, result: (await h(params ?? {})) ?? null };
        } catch (e) {
          body = { ok: false, error: { message: e instanceof Error ? e.message : String(e) } };
        }
      }
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }
    if (url.includes("/__melon/events")) {
      let mine: ((line: string) => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          mine = (line) => controller.enqueue(enc.encode(line));
          downlinks.add(mine);
        },
        cancel() {
          if (mine) downlinks.delete(mine);
        },
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
    }
    if (url.includes("/__melon/stream")) return new Response("{}");
    return realFetch(input, init);
  };
  return { emit, log, markdown, docs };
}
