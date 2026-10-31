/**
 * Terminal pane — a state-of-the-art xterm.js terminal bound to a Core PTY over raw streams
 * (PLAN.md §9.2). The PTY is a Core-owned resource: closing the view detaches it but does NOT kill it
 * (§1.3). VSCode-grade features: WebGL renderer, clickable web links + file:line detection, find
 * (⌘F), copy/paste/clear shortcuts, Unicode 11 widths, a block cursor, and a robust reflow so
 * switching tabs never corrupts a running TUI.
 */
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type IDisposable, type ILink } from "@xterm/xterm";
import { useEffect, useRef, useState, type ReactNode } from "react";

// Exposed for the NATIVE tool context menu (engine, melon://terminal) to drive xterm — its selection
// lives on a canvas, not the DOM, so the engine routes Copy/Paste/Select All/Clear back through here.
declare global {
  interface Window {
    __melonTerm?: { hasSelection(): boolean; copy(): void; paste(): void; selectAll(): void; clear(): void };
  }
}
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";
import { statusLabel, statusMatches, type PtyStatusLike } from "./termStatus.js";

// A VSCode-grade dark palette so TUIs (Claude, vim, htop…) render with correct, vivid ANSI colors.
const THEME = {
  background: "#1a1b1e",
  foreground: "#e6e7ea",
  cursor: "#e6e7ea",
  cursorAccent: "#1a1b1e",
  selectionBackground: "#3a4a63",
  black: "#2a2c31",
  red: "#ff5c57",
  green: "#5af78e",
  yellow: "#f3f99d",
  blue: "#57c7ff",
  magenta: "#ff6ac1",
  cyan: "#9aedfe",
  white: "#d7dae0",
  brightBlack: "#686a6f",
  brightRed: "#ff5c57",
  brightGreen: "#5af78e",
  brightYellow: "#f3f99d",
  brightBlue: "#57c7ff",
  brightMagenta: "#ff6ac1",
  brightCyan: "#9aedfe",
  brightWhite: "#f1f1f0",
};

// file or file:line[:col] — needs either a slash OR a trailing :line so plain words/versions (1.2.3)
// don't match. Opens the matched path in an editor tab.
const FILE_RE =
  /(?:\.{0,2}\/)?(?:[\w.\-]+\/)+[\w.\-]+\.[A-Za-z][\w]{0,8}(?::\d+(?::\d+)?)?|[\w.\-]+\.[A-Za-z][\w]{0,8}:\d+(?::\d+)?/g;

export function TerminalPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, command, sid } = paneParams(props);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [connStatus, setConnStatus] = useState<PtyStatusLike | null>(null);

  useEffect(() => {
    if (!spaceId || !hostRef.current) return;
    const term = new Terminal({
      fontSize: 13,
      // A LITERAL font stack — xterm measures the font on a canvas, where CSS var() does NOT resolve.
      fontFamily:
        '"SFMono-Regular", "SF Mono", Menlo, Monaco, "JetBrains Mono", "Cascadia Code", "Courier New", monospace',
      fontWeight: "400",
      fontWeightBold: "600",
      lineHeight: 1.2,
      letterSpacing: 0,
      theme: THEME,
      cursorBlink: true,
      cursorStyle: "block", // VSCode/iTerm-style block cursor
      cursorInactiveStyle: "outline",
      scrollback: 10000,
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      allowProposedApi: true,
      drawBoldTextInBrightColors: true,
    });
    termRef.current = term;
    // Expose terminal actions so the native tool context menu (engine, melon://terminal) can drive xterm
    // — its selection lives on a canvas, not the DOM, so the generic copy/paste path can't reach it.
    window.__melonTerm = {
      hasSelection: () => term.hasSelection(),
      copy: () => {
        if (term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection());
        }
      },
      paste: () => {
        void navigator.clipboard.readText().then((t) => {
          if (t) term.paste(t);
        });
      },
      selectAll: () => term.selectAll(),
      clear: () => term.clear(),
    };

    const fit = new FitAddon();
    const search = new SearchAddon();
    searchRef.current = search;
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    // Clickable web links → open in a new Melon tab.
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, "_blank")));
    term.open(hostRef.current);
    // WebGL renderer for crisp, fast text (fall back silently to the DOM renderer if unavailable).
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      /* DOM renderer */
    }

    // Scrollback is persisted + replayed by the CORE (keyed by the tab's stable `sid`) — it returns the
    // prior output in the pty.create response, which we paint before the fresh shell runs (see connect()).
    let restored = false;

    // file:line detection → open the file in an editor tab.
    const fileLinks: IDisposable = term.registerLinkProvider({
      provideLinks(y, cb) {
        const line = term.buffer.active.getLine(y - 1);
        if (!line) {
          cb(undefined);
          return;
        }
        const text = line.translateToString(true);
        const links: ILink[] = [];
        for (const m of text.matchAll(FILE_RE)) {
          const raw = m[0];
          const idx = m.index ?? 0;
          const [path, lineNo] = raw.split(":");
          links.push({
            range: { start: { x: idx + 1, y }, end: { x: idx + raw.length, y } },
            text: raw,
            activate: () => window.open(toolURL("editor", { path, line: lineNo }), "_blank"),
          });
        }
        cb(links.length ? links : undefined);
      },
    });

    // Connection state for reconnect-on-⏎ (remote ssh sessions can drop). Declared before the key
    // handler so it can read them; `reconnect` is wired to connect() once that's defined below.
    let disconnected = false;
    let reconnect: () => void = () => {};

    // ⌘-shortcuts handled here (return false → NOT forwarded to the PTY). Everything else — including
    // Ctrl-C/Ctrl-K/arrows/etc. — passes straight through to the shell.
    term.attachCustomKeyEventHandler((e) => {
      // While disconnected, swallow keystrokes; ⏎ reconnects the session in place.
      if (disconnected) {
        if (e.type === "keydown" && e.key === "Enter") reconnect();
        return false;
      }
      if (e.type !== "keydown" || !e.metaKey || e.ctrlKey || e.altKey) return true;
      switch (e.key.toLowerCase()) {
        case "c":
          if (term.hasSelection()) {
            void navigator.clipboard.writeText(term.getSelection());
            return false;
          }
          return true;
        // Paste: read the clipboard ourselves and write into the PTY. (The native Edit▸Paste path is
        // unreliable for xterm; doing it here + ACCEPT_ALL clipboard perms on internal views makes it
        // work.) Returning false stops xterm from also inserting the keystroke.
        case "v":
          void navigator.clipboard
            .readText()
            .then((t) => {
              if (t) term.paste(t);
            })
            .catch(() => {});
          return false;
        case "a":
          term.selectAll();
          return false;
        case "k":
          term.clear();
          return false; // clear screen + scrollback (iTerm/VSCode ⌘K)
        case "f":
          setFindOpen((o) => !o);
          return false;
        default:
          return true;
      }
    });

    // Copy-on-select (like tmux / Linux terminals): selecting text copies it immediately, so it works
    // even though the native Edit▸Copy menu intercepts ⌘C (xterm's selection isn't a DOM selection the
    // browser's Copy() can see). ⌘V / right-click paste from the clipboard.
    term.onSelectionChange(() => {
      const sel = term.getSelection();
      if (sel) void navigator.clipboard.writeText(sel);
    });

    let disposed = false;
    let unsub: (() => void) | null = null;
    let unsubClose: (() => void) | null = null;
    let termId: string | null = null;
    let firstConnect = true;
    let connected = false; // gates the first PTY connect on real layout + a measured font (startWhenReady)

    // Forward typed input to the current PTY. Registered ONCE — the Terminal persists across reconnects,
    // so it reads the live `termId` and always targets the active session (no stacked/duplicate handlers).
    // While disconnected `termId` is null, so input is dropped (⏎-to-reconnect is handled in the key handler).
    term.onData((d) => {
      if (termId) client.sendStream(termId, d);
    });

    // Remote (ssh) sessions auto-reconnect in the Core; surface that as a small non-blocking badge.
    const offStatus = client.on("pty.status", (p) => {
      if (disposed || !statusMatches(p, termId, sid)) return;
      setConnStatus(p.state === "reconnecting" || p.state === "failed" ? p : null);
    });

    // Connect (or reconnect) the PTY. A remote (ssh) space's session can drop; on close we surface a
    // clear message and ⏎ reconnects in place — so a flaky network never leaves a silently-dead terminal.
    const connect = () => {
      disconnected = false;
      unsub?.();
      unsubClose?.();
      void client
        .call("pty.create", { spaceId, cols: term.cols, rows: term.rows, sid })
        .then((session) => {
          if (disposed) return;
          termId = session.id;
          // Paint the Core-persisted history before live output, on the FIRST connect only (a reconnect
          // already shows it). The fresh shell's prompt then appends below the restored buffer.
          if (firstConnect && session.scrollback) {
            term.write(session.scrollback);
            // Visually separate the recovered buffer from the live session that resumes below.
            term.writeln("\r\n\x1b[90m──────── session recovered · new output below ────────\x1b[0m");
            restored = true;
          }
          unsub = client.onStream(session.id, (data) => term.write(data));
          unsubClose = client.onStreamClose(session.id, () => {
            disconnected = true;
            termId = null;
            term.writeln("\r\n\x1b[90m── session ended · press ⏎ to reconnect ──\x1b[0m");
          });
          term.onTitleChange((t) => {
            if (t) document.title = t;
          }); // OSC 0/2 → tab title
          // Don't re-run the launch command when the session is being REVIVED (its output is already in
          // the restored buffer) — only on the very first open.
          if (firstConnect && command && !restored) client.sendStream(session.id, command + "\n");
          firstConnect = false;
          // Ensure the PTY winsize matches the grid we actually rendered at (belt-and-suspenders after a
          // recovery/reconnect) so the shell wraps at the right column.
          if (termId) void client.call("pty.resize", { id: termId, cols: term.cols, rows: term.rows });
        })
        .catch((e) => {
          disconnected = true;
          term.writeln(`\r\n[failed to start terminal: ${String(e)}]`);
        });
    };
    reconnect = connect;

    // xterm fits to a WHOLE number of rows, leaving a few leftover pixels at the bottom. Because the
    // host background is the terminal's own colour, that gap is invisible — so the bottom line is never
    // a clipped partial line. (We do NOT reposition the .xterm element — doing so detaches the hidden
    // input textarea and kills keyboard focus.)
    const reflow = () => {
      if (disposed || !hostRef.current || hostRef.current.clientHeight < 4 || hostRef.current.clientWidth < 20) return;
      fit.fit();
      if (termId) void client.call("pty.resize", { id: termId, cols: term.cols, rows: term.rows });
    };
    // Coalesce rapid ResizeObserver bursts (window drag), and only reflow once the size SETTLES (a short
    // debounce) so the terminal snaps straight to the final grid instead of reflowing every frame.
    // Defer the first fit + PTY connect until the host has real layout AND the monospace font is measured.
    // xterm derives its column count from the measured cell width; fitting before the font loads (or before
    // flex layout gives the host a width) computes a too-wide cell → far too few columns, so the recovered
    // scrollback and the first prompt wrap every couple of characters (then "unwrap with gaps" on a later
    // resize). Driven from rAF, the ResizeObserver, and re-show — whichever sizes the host first.
    const sized = () => !!hostRef.current && hostRef.current.clientWidth >= 20 && hostRef.current.clientHeight >= 4;
    const startWhenReady = () => {
      if (disposed || connected || !sized()) return;
      connected = true;
      fit.fit();
      term.focus();
      connect();
    };
    void (document.fonts?.ready ?? Promise.resolve()).then(() => requestAnimationFrame(startWhenReady));

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReflow = () => {
      if (!connected) {
        startWhenReady();
        return;
      } // not connected yet → use the first real size to start
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        reflow();
      }, 60);
    };
    const ro = new ResizeObserver(scheduleReflow);
    ro.observe(hostRef.current);
    // The engine keeps this WebContents mounted on tab switch (no detach), but a redraw + refocus on
    // re-show is still nice.
    const onVisible = () => {
      if (document.visibilityState === "visible")
        requestAnimationFrame(() => {
          if (!connected) startWhenReady();
          else reflow();
          term.focus();
        });
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);

    return () => {
      disposed = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
      fileLinks.dispose();
      unsub?.();
      unsubClose?.();
      offStatus();
      term.dispose();
      termRef.current = null;
      if (window.__melonTerm) delete window.__melonTerm;
      // Intentionally NOT killing the PTY — it survives the view (resource, §1.3).
    };
  }, [client, spaceId, command, sid]);

  const runFind = (back = false) => {
    const s = searchRef.current;
    if (!s || !findText) return;
    back ? s.findPrevious(findText) : s.findNext(findText);
  };

  if (!spaceId)
    return (
      <div className="pane">
        <div className="muted" style={{ padding: 12 }}>
          Terminal needs a folder-backed Space.
        </div>
      </div>
    );
  return (
    <div
      className="pane"
      style={{ position: "relative", background: THEME.background }}
      onMouseDown={() => termRef.current?.focus()}
    >
      {findOpen && (
        <div className="term-find">
          <input
            autoFocus
            value={findText}
            placeholder="Find"
            onChange={(e) => {
              setFindText(e.target.value);
              requestAnimationFrame(() => runFind());
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") runFind(e.shiftKey);
              if (e.key === "Escape") {
                setFindOpen(false);
                termRef.current?.focus();
              }
            }}
          />
          <button onClick={() => runFind(true)} title="Previous">
            ↑
          </button>
          <button onClick={() => runFind(false)} title="Next">
            ↓
          </button>
          <button
            onClick={() => {
              setFindOpen(false);
              termRef.current?.focus();
            }}
            title="Close"
          >
            ✕
          </button>
        </div>
      )}
      {statusLabel(connStatus) && (
        <div className={`term-status ${statusLabel(connStatus)!.tone}`} role="status" aria-live="polite">
          {statusLabel(connStatus)!.text}
        </div>
      )}
      {/* position:relative + overflow:hidden = the bottom-anchor context; bg = terminal colour so the
          top rounding gap and any resize clear are imperceptible (dark-on-dark). */}
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, padding: 6, background: THEME.background }} />
      <style>{CSS}</style>
    </div>
  );
}

const CSS = `
.term-status{position:absolute;bottom:10px;right:14px;z-index:5;pointer-events:none;font-size:11px;padding:3px 9px;
  border-radius:999px;background:rgba(38,39,43,.92);color:#f3f99d;border:1px solid var(--border,#3a3b40)}
.term-status.error{color:#ff8a85}
.term-find{position:absolute;top:8px;right:14px;z-index:5;display:flex;gap:4px;align-items:center;
  background:var(--bg-raised,#26272b);border:1px solid var(--border,#3a3b40);border-radius:8px;padding:4px 6px;
  box-shadow:0 4px 14px rgba(0,0,0,.4)}
.term-find input{background:transparent;border:0;outline:0;color:var(--text,#eee);font-size:12px;width:140px}
.term-find button{background:transparent;border:0;color:var(--text-muted,#aaa);cursor:pointer;font-size:12px;padding:2px 5px;border-radius:5px}
.term-find button:hover{background:var(--bg-hover,#34353a);color:#fff}
`;
