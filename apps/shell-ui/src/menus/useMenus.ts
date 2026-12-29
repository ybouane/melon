import type { HistoryEntry, Host, KeyBinding } from "@melon/bridge";
import { useCallback, useEffect, useRef, useState } from "react";
import { showMenu, type MenuEntry } from "../menu.js";
import { onShortcutsChange } from "../shortcutPrefs.js";
import { bindings, matchKey, VK } from "../shortcuts.js";
import { activeOf, runCommand } from "./commands.js";
import type { MenuContext } from "./contextMenus.js";
import { mainMenu } from "./mainMenu.js";
import { t as tr } from "@melon/i18n";

const WARN_KEY = "melon.warnBeforeQuitting";
/** How long the quit keys are held with Warn Before Quitting on (macOS QuitConfirm: 1.0 s). */
const HOLD_MS = 1000;

/** While the ⌃Tab switcher is open its own keys come first (macOS MainWindowController.swift:2809-2819). */
const SWITCHER_KEYS: KeyBinding[] = [
  { id: "switcherCancel", key: VK.Esc, priority: "melon" },
  { id: "switcherCommit", key: VK.Enter, priority: "melon" },
  { id: "switcherPrevious", key: VK.Left, priority: "melon" },
  { id: "switcherNext", key: VK.Right, priority: "melon" },
];

/** A text field of the shell itself, where some keys are the field's (Back/Forward on Alt+arrows, Esc). */
const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
};

/**
 * The shortcut table and the main menu, wired: the keys go to the native side (`keys.set`) and come back as
 * `shortcut` events while a page has the keyboard, are matched here while the shell UI has it, and run the same
 * commands as the burger menu's rows. Also the `--melon-*` launch hooks.
 */
export type MenuBase = Omit<MenuContext, "showMainMenu" | "quit">;

/** Keys of the open Space editor's own fields: caret moves and deletes by line, select all, copy, paste, cut, undo. */
const editorAllows = (e: KeyboardEvent) =>
  e.ctrlKey && !e.altKey && !(e.key === "Tab") && ([37, 38, 39, 40, 8, 46, 36, 35].includes(e.keyCode) || ["a", "c", "v", "x", "z", "y"].includes(e.key.toLowerCase()));

export function useMenus(base: MenuBase, host: Host, switcherOpen: boolean, launch: (args: readonly string[]) => void) {
  const live = useRef<MenuContext>(base as MenuContext);
  const switcherOpenRef = useRef(switcherOpen);
  switcherOpenRef.current = switcherOpen;
  const launchRef = useRef(launch);
  launchRef.current = launch;
  const [warn, setWarn] = useState(() => localStorage.getItem(WARN_KEY) === "1");
  // The "Hold Ctrl+Shift+Q to Quit" notice: shown while the keys are held, then fading out for 0.25 s (QuitConfirm).
  const [holding, setHoldingState] = useState<"on" | "out" | false>(false);
  const fade = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setHolding = useCallback((on: boolean) => {
    clearTimeout(fade.current);
    if (on) return setHoldingState("on");
    setHoldingState((was) => (was ? "out" : false));
    fade.current = setTimeout(() => setHoldingState(false), 250);
  }, []);
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastFind = useRef<string>("");

  const quit = useCallback(
    (fromKey: boolean) => {
      // A menu click quits at once; the key is held for a second when the warning is on.
      if (!fromKey || localStorage.getItem(WARN_KEY) !== "1") return live.current.command({ type: "app.quit" });
      if (hold.current) return;
      setHolding(true);
      hold.current = setTimeout(() => {
        hold.current = undefined;
        setHolding(false);
        live.current.command({ type: "app.quit" });
      }, HOLD_MS);
    },
    [setHolding],
  );
  const release = useCallback(() => {
    if (!hold.current) return;
    clearTimeout(hold.current);
    hold.current = undefined;
    setHolding(false);
  }, []);

  const run = useCallback(
    (id: string, repeat = false) => {
      const c = live.current;
      if (id === "quit") return void (!repeat && quit(true));
      if (id === "switcherCancel") return c.dismiss();
      if (id === "switcherCommit") return c.switcher("ctrlUp");
      // Held keys repeat only where repeating means something (stepping tabs, zoom).
      if (repeat && !/^(switcher|nextTab|previousTab|zoom|moveTab)/.test(id)) return;
      if (id === "mainMenu") return openMainMenu();
      runCommand(id, c);
    },
    // openMainMenu is stable (reads live refs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [quit],
  );

  // The table, sent again while the switcher is open (its keys come first).
  useEffect(() => {
    const send = () => host.send({ type: "keys.set", keys: bindings(switcherOpen ? SWITCHER_KEYS : []) });
    send();
    // Again when Settings ▸ Shortcuts changes a key or a priority.
    return onShortcutsChange(send);
  }, [host, switcherOpen]);

  useEffect(
    () =>
      host.listen((e) => {
        if (e.type === "shortcut") {
          if (e.name === "keyUp") release();
          else run(e.name, e.repeat);
        } else if (e.type === "launch") {
          // The notice alone, for screenshots (macOS --melon-test-quithud).
          if (e.args.includes("--melon-test-quithud")) setHolding(true);
          launchRef.current(e.args);
        }
      }),
    [host, run, release],
  );

  // The same keys while the shell UI itself has the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const c = live.current;
      if (e.key === "Control" || e.key === "Shift" || e.key === "Alt") return;
      // The open Space editor lets through typing and text editing, not the browser's shortcuts (new tab, switch Space
      // or tab, close…), which would act on the window behind it (macOS SpaceEditor.allowsKey).
      if ((e.ctrlKey || e.altKey) && !e.getModifierState("AltGraph") && document.querySelector(".se") && !editorAllows(e)) {
        if (e.key !== "Escape") e.preventDefault();
        return;
      }
      if (e.ctrlKey && e.key === "Tab" && !e.altKey) {
        e.preventDefault();
        return run(e.shiftKey ? "switcherPrevious" : "switcherNext", e.repeat);
      }
      if (switcherOpenRef.current) {
        const s = SWITCHER_KEYS.find((k) => k.key === e.keyCode && !e.ctrlKey && !e.altKey && !e.shiftKey);
        if (s) {
          e.preventDefault();
          return run(s.id);
        }
      }
      if (e.key === "Escape" && !e.shiftKey) {
        e.preventDefault();
        return c.dismiss();
      }
      if (e.getModifierState("AltGraph")) return;
      const s = matchKey(e);
      if (!s) return;
      // A field of Melon's own keeps its caret keys (macOS: ⌘←/⌘→ in an NSText).
      if (typing(e) && /^(back|forward)(Alt)?$/.test(s.id)) return;
      e.preventDefault();
      run(s.id, e.repeat);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === "Control") run("ctrlUp");
      if (e.key === "Control" || e.key === "Shift" || e.key === "Alt") release();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onUp);
    };
  }, [run, release]);
  /** The History menu's tail comes from Chrome's history of the Space's profile, asked for as the menu opens. */
  const recentHistory = useCallback(async () => {
    const c = live.current;
    const space = c.spaces.find((s) => s.id === c.tabs.space);
    const profile = space?.profileId ?? space?.id ?? "";
    return new Promise<readonly { url: string; title: string }[]>((resolve) => {
      const stop = host.listen((e) => {
        if (e.type === "history.recent" && e.profile === profile) {
          stop();
          clearTimeout(timer);
          resolve(e.items);
        }
      });
      const timer = setTimeout(() => {
        stop();
        resolve([]);
      }, 400);
      host.send({ type: "history.recent", profile, max: 15 });
    });
  }, [host]);

  /** File ▸ Web Apps lists the Space profile's installed apps, asked for as the menu opens. */
  const webApps = useCallback(async () => {
    const c = live.current;
    const space = c.spaces.find((s) => s.id === c.tabs.space);
    const profile = space?.profileId ?? space?.id ?? "";
    return new Promise<readonly { id: string; name: string; url: string }[]>((resolve) => {
      const stop = host.listen((e) => {
        if (e.type === "webapp.list" && e.profile === profile) {
          stop();
          clearTimeout(timer);
          resolve(e.apps);
        }
      });
      const timer = setTimeout(() => {
        stop();
        resolve([]);
      }, 400);
      host.send({ type: "webapp.list", profile });
    });
  }, [host]);

  const anchor = useRef<{ clientX: number; clientY: number }>({ clientX: 8, clientY: 44 });
  const openMainMenu = useCallback(
    async (at?: { clientX: number; clientY: number }) => {
      if (at) anchor.current = at;
      else {
        // From the keyboard: under the burger button, as a click would open it.
        const r = document.querySelector(".titlebar .menu-button")?.getBoundingClientRect();
        if (r && r.width) anchor.current = { clientX: r.left, clientY: r.bottom + 4 };
      }
      const [history, apps] = await Promise.all([recentHistory(), webApps()]);
      const c = live.current;
      const { id: page } = activeOf(c);
      const entries: MenuEntry[] = mainMenu(c, {
        history,
        webApps: apps,
        uninstallWebApp: (app) => {
          const space = c.spaces.find((s) => s.id === c.tabs.space);
          c.command({ type: "webapp.uninstall", profile: space?.profileId ?? space?.id ?? "", app });
        },
        warnBeforeQuitting: localStorage.getItem(WARN_KEY) === "1",
        setWarnBeforeQuitting: (on) => {
          localStorage.setItem(WARN_KEY, on ? "1" : "0");
          setWarn(on);
        },
        canUpdate: true,
        canSendFeedback: !!c.reportProblem,
        reportProblem: c.reportProblem,
        showLogs: () => c.command({ type: "app.revealLogs" }),
        clearHistory: () => {
          if (c.confirmClearHistory) return c.confirmClearHistory();
          const space = c.spaces.find((s) => s.id === c.tabs.space);
          c.command({ type: "history.clear", profile: space?.profileId ?? space?.id ?? "" });
        },
        edit: (action) => {
          if (page) c.command({ type: "page.edit", page, action });
          else document.execCommand(action === "pasteAndMatchStyle" ? "paste" : action);
        },
      });
      void showMenu(c.command, anchor.current, entries);
    },
    [recentHistory, webApps],
  );

  /** The Back/Forward history menu (macOS HistoryMenu): nearest first; empty says so. */
  const backForwardMenu = useCallback(
    async (dir: "back" | "forward", at: { clientX: number; clientY: number }) => {
      const c = live.current;
      const { id: page } = activeOf(c);
      if (!page) return;
      const lists = await new Promise<{ back: HistoryEntry[]; forward: HistoryEntry[] } | null>((resolve) => {
        const stop = host.listen((e) => {
          if (e.type === "page.history" && e.page === page) {
            stop();
            clearTimeout(timer);
            resolve(e);
          }
        });
        const timer = setTimeout(() => {
          stop();
          resolve(null);
        }, 400);
        host.send({ type: "page.history.list", page });
      });
      const rows = lists?.[dir] ?? [];
      const entries: MenuEntry[] = rows.length
        ? rows.map((h) => ({
            label: h.title || h.url,
            icon: "globe",
            // Ctrl-click opens the entry in a new tab instead of going there.
            run: (how) => (how?.newTab ? c.openTab(h.url, "tab") : c.command({ type: "page.history", page, offset: h.offset })),
          }))
        : [{ label: dir === "forward" ? tr("No forward history") : tr("No back history"), disabled: true }];
      void showMenu(c.command, at, entries);
    },
    [host],
  );

  /** The find bar's search, remembered for Find Next / Find Previous. */
  const search = useCallback((text: string) => {
    lastFind.current = text;
  }, []);

  const ctx: MenuContext = {
    ...base,
    showMainMenu: () => void openMainMenu(),
    quit: () => quit(false),
    backForwardMenu: (dir, at) => void backForwardMenu(dir, at),
  };
  live.current = ctx;
  return { ctx, run, openMainMenu, search, lastFind, holding, warn };
}
