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
import { RUN, SPACE, scene, type SceneName } from "./scenes.js";
import { draftKey, saveDraft } from "../composer/drafts.js";

const q = new URLSearchParams(location.search);
const name = (q.get("scene") ?? "working") as SceneName;
const sc = scene(name);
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

createRoot(document.getElementById("root")!).render(
  <ClientProvider>
    <AgentsPane {...paneProps} />
  </ClientProvider>,
);
