/**
 * The agent pane against a fixture thread, for screenshots and UI work without a Core:
 * `?scene=working|thinking|needs|external|queued|paused|settled|legacy|composer|imported|sessions&theme=light|dark`.
 */
import { createRoot } from "react-dom/client";
import type { IDockviewPanelProps } from "dockview";
import { ClientProvider } from "@melon/client";
import "@melon/ui/tokens.css";
import "../../../styles.css";
import { AgentsPane } from "../../AgentsPane.js";
import { installMockCore } from "./mockCore.js";
import { RUN, SPACE, jsonScene, scene, type SceneName } from "./scenes.js";
import { draftKey, saveDraft } from "../composer/drafts.js";

const q = new URLSearchParams(location.search);
const name = (q.get("scene") ?? "working") as SceneName | "json" | "jsonall";
const sc =
  name === "json" || name === "jsonall"
    ? jsonScene(await (await fetch("/thread.json")).json(), name === "jsonall")
    : scene(name);
document.documentElement.dataset.theme = q.get("theme") === "dark" ? "dark" : "light";
// The Space's colour (SinglePane sets it for a real tool tab).
document.documentElement.style.setProperty("--accent", q.get("accent") ?? "hsl(152 52% 40%)");
try {
  localStorage.clear();
} catch {
  /* ignore */
}
if (sc.draft) saveDraft(draftKey(null, SPACE), sc.draft);
if (!sc.creating && !q.has("run")) {
  const u = new URL(location.href);
  u.searchParams.set("run", RUN);
  history.replaceState(null, "", u.href);
}
installMockCore(sc);
// The newest turn, for tests that stream into it (`window.__melonMock.emit`).
(window as unknown as { __fixtureTurn?: string }).__fixtureTurn = sc.snapshot?.turns.filter((t) => t.status === "running").at(-1)?.turnId ?? sc.snapshot?.turns.at(-1)?.turnId;
const paneProps = { params: { spaceId: SPACE } } as unknown as IDockviewPanelProps;
// `?click=Show diff,…`: press buttons by their text once the pane has drawn (screenshots of opened states).
const clicks = (q.get("click") ?? "").split(",").filter(Boolean);
if (clicks.length)
  setTimeout(() => {
    for (const label of clicks) {
      const b = [...document.querySelectorAll<HTMLElement>("button,[role=button]")].find((x) =>
        x.textContent?.trim().startsWith(label),
      );
      b?.click();
    }
  }, 1200);
// `?probe=composer`: at the end of the conversation, type three new lines in the composer, then delete them; the title
// then says how far the end of the conversation is from the bottom of its list (0 = still at the end).
if (q.get("probe") === "composer")
  setTimeout(async () => {
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    };
    const wait = async (ms: number) => {
      await new Promise((r) => setTimeout(r, ms));
      await frames(6);
    };
    const scroller = (): HTMLElement | null =>
      [...document.querySelectorAll<HTMLElement>(".ag-log, .ag-log *")].find((e) => e.scrollHeight > e.clientHeight + 4 && getComputedStyle(e).overflowY !== "visible") ?? null;
    const gap = (): number => {
      const el = scroller();
      return el ? Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) : -1;
    };
    const before = gap();
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    pm?.focus();
    for (let i = 0; i < 3; i++) document.execCommand("insertParagraph");
    await wait(400);
    const grown = gap();
    for (let i = 0; i < 3; i++) document.execCommand("delete");
    await wait(600);
    const after = gap();
    // Then a reply comes in: still at the end, the view follows it.
    const turn = (window as unknown as { __fixtureTurn?: string }).__fixtureTurn;
    const mock = (window as unknown as { __melonMock: { emit: (e: string, p: unknown) => void } }).__melonMock;
    mock.emit("agent.thread", {
      threadId: RUN,
      seq: 100_000,
      event: {
        type: "item.upserted",
        item: { itemId: "probe-reply", turnId: turn, ordinal: 99_999, type: "assistant_message", status: "completed",
          payload: { text: Array.from({ length: 12 }, (_, i) => `A new paragraph of the reply, number ${i + 1}.`).join("\n\n") } },
      },
    });
    await wait(900);
    document.title = JSON.stringify({ before, grown, after, reply: gap() });
  }, 2500);
// `?probe=scrollup`: at the end, scroll up a little (a wheel), then a reply comes in; the title says whether the view
// stayed where the reader put it (`moved` 0) or was pulled back to the end.
if (q.get("probe") === "scrollup")
  setTimeout(async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const el = [...document.querySelectorAll<HTMLElement>(".ag-log, .ag-log *")].find((e) => e.scrollHeight > e.clientHeight + 4 && getComputedStyle(e).overflowY !== "visible");
    if (!el) return void (document.title = "no scroller");
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -30, bubbles: true }));
    el.scrollTop -= 30;
    await wait(300);
    const top = el.scrollTop;
    const turn = (window as unknown as { __fixtureTurn?: string }).__fixtureTurn;
    (window as unknown as { __melonMock: { emit: (e: string, p: unknown) => void } }).__melonMock.emit("agent.thread", {
      threadId: RUN,
      seq: 100_001,
      event: { type: "item.upserted", item: { itemId: "probe-reply-2", turnId: turn, ordinal: 99_998, type: "assistant_message", status: "completed",
        payload: { text: "A reply that arrives while the reader looks a few lines up." } } },
    });
    await wait(900);
    document.title = JSON.stringify({ moved: Math.round(el.scrollTop - top), gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) });
  }, 2500);
// `?probe=older`: scroll up near the top so older messages page in; the title says how far the row that was on screen
// moved (0 = the view stayed on it).
if (q.get("probe") === "older")
  setTimeout(async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const el = [...document.querySelectorAll<HTMLElement>(".ag-log, .ag-log *")].find((e) => e.scrollHeight > e.clientHeight + 4 && getComputedStyle(e).overflowY !== "visible");
    if (!el) return void (document.title = "no scroller");
    const rowAt = (): { key: string; y: number } | null => {
      const top = el.getBoundingClientRect().top;
      for (const r of el.querySelectorAll<HTMLElement>("[data-row-key]")) {
        const b = r.getBoundingClientRect();
        if (b.bottom > top + 40) return { key: r.dataset.rowKey!, y: Math.round(b.top - top) };
      }
      return null;
    };
    const rows0 = el.querySelectorAll("[data-row-key]").length;
    for (let i = 0; i < 12; i++) {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      el.scrollTop = Math.max(0, el.scrollTop - 400);
      await wait(120);
    }
    const before = rowAt();
    await wait(2500);
    const after = before ? [...el.querySelectorAll<HTMLElement>("[data-row-key]")].find((r) => r.dataset.rowKey === before.key) : null;
    const y = after ? Math.round(after.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
    document.title = JSON.stringify({ row: before?.key, y0: before?.y, y1: y, moved: y == null || !before ? null : y - before.y, rows0, rows1: el.querySelectorAll("[data-row-key]").length });
  }, 2500);
// `?type=…`: put the caret after this text in the composer, so the markers under it show.
const caretAfter = q.get("caret");
if (caretAfter)
  setTimeout(() => {
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) return;
    const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(caretAfter);
      if (i >= 0) {
        pm.focus();
        const r = document.createRange();
        r.setStart(n, i + caretAfter.length);
        r.collapse(true);
        const sel = getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        break;
      }
    }
  }, 1000);

// `?scroll=up|top`: scroll the conversation away from the end (the scroll-to-bottom button), or to the top (paging).
const scroll = q.get("scroll");
if (scroll)
  setTimeout(() => {
    const log = document.querySelector<HTMLElement>(".ag-log");
    if (!log) return;
    log.scrollTop = scroll === "top" ? 0 : Math.max(0, log.scrollTop - 700);
    // New content arriving below while scrolled up: the button shows a dot.
    if (q.has("arrive"))
      setTimeout(() => {
        const mock = (window as unknown as { __melonMock: { emit(e: string, p: unknown): void } }).__melonMock;
        mock.emit("agent.thread", {
          threadId: RUN,
          seq: 2000,
          event: { type: "turn.upserted", seq: 2000, eventId: "e2000", threadId: RUN, at: 0, turn: { turnId: "t-new", ordinal: 999, origin: "user", status: "running", text: "One more thing: log the misses", requestedAt: Date.now(), mode: "auto", providerTurnIds: [], steers: [] } },
        });
      }, 400);
  }, 1500);

createRoot(document.getElementById("root")!).render(
  <ClientProvider>
    <AgentsPane {...paneProps} />
  </ClientProvider>,
);
