/**
 * Terminal pane: an xterm.js terminal bound to a Core PTY over raw streams. The PTY is a Core-owned
 * resource, so closing the view detaches it but does NOT kill it (§1.3). WebGL renderer, clickable web links and
 * file:line links, find in scrollback, copy/paste/clear shortcuts, Unicode 11 widths, a token-built theme, and
 * designed connecting, exited and disconnected states over a quiet status footer.
 */
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type IDisposable, type ILink } from "@xterm/xterm";
import { useEffect, useRef, useState, type ReactNode } from "react";

// Exposed for the NATIVE tool context menu (engine, melon://terminal) to drive xterm: its selection lives on a canvas,
// not the DOM, so the engine routes Copy/Paste/Select All/Clear back through here. `find` is for the shell's ⌘F.
declare global {
  interface Window {
    __melonTerm?: {
      hasSelection(): boolean;
      copy(): void;
      paste(): void;
      selectAll(): void;
      clear(): void;
      find(): void;
    };
  }
}
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";
import { LineIcon } from "./gitIcons.js";
import { APPLE } from "./keyHints.js";
import { buildTheme, readMonoFont, readTokens, searchDecorations } from "./terminalTheme.js";
import { altArrowSequence } from "./terminalKeys.js";
import {
  closedPhase,
  displayCwd,
  exitSummary,
  findCountLabel,
  findFileLinks,
  footerState,
  isInside,
  parseGitHead,
  parseOsc7,
  resolveLinkPath,
  spaceRelative,
  statusLabel,
  statusMatches,
  isConsolePathTitle,
  shellLabel,
  type PtyStatusLike,
  type TermPhase,
} from "./termStatus.js";
import { t as tr } from "@melon/i18n";

interface FindResults {
  resultIndex: number;
  resultCount: number;
}

export function TerminalPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaces } = useApp();
  const { spaceId, command, ticket, sid } = paneParams(props);
  const space = spaces.find((s) => s.id === spaceId);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const decorationsRef = useRef<ReturnType<typeof searchDecorations> | null>(null);
  const reconnectRef = useRef<() => void>(() => {});
  const findOpenRef = useRef(false);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [findResults, setFindResults] = useState<FindResults | null>(null);
  const [connStatus, setConnStatus] = useState<PtyStatusLike | null>(null);
  const [phase, setPhase] = useState<TermPhase>({ kind: "connecting" });
  const [session, setSession] = useState<{ cwd: string; shell: string } | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  findOpenRef.current = findOpen;

  const hostName = space?.folder?.ssh;

  const openFind = () => {
    // Reopening restores the last search's highlights and count.
    if (!findOpen && findText) runFind(findText);
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };
  const openFindRef = useRef(openFind);
  openFindRef.current = openFind;

  useEffect(() => {
    if (!spaceId || !hostRef.current) return;
    const initial = readTokens();
    const term = new Terminal({
      fontSize: 13,
      fontFamily: readMonoFont(),
      fontWeight: "400",
      fontWeightBold: "600",
      lineHeight: 1.3,
      letterSpacing: 0,
      theme: buildTheme(initial.tokens, initial.mode),
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      scrollback: 10000,
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      // Hyperlinks printed by programs (OSC 8: Claude Code, `ls --hyperlink`, gcc…). xterm's default asks "this link could
      // be dangerous", opens a blank window and sets its address afterwards, which in Melon left a blank tab. Open them
      // like any other link: web pages in a new Melon tab, local files in the editor; other schemes are ignored.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (_e, uri) => openTerminalHyperlink(uri),
      },
      allowProposedApi: true,
      // The scrollbar's width, matching the other tools' (FitAddon leaves this much room beside the text).
      overviewRuler: { width: 10 },
      drawBoldTextInBrightColors: true,
    });
    termRef.current = term;
    decorationsRef.current = searchDecorations(initial.tokens);
    // Expose terminal actions so the native tool context menu (engine, melon://terminal) can drive xterm.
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
      find: () => openFindRef.current(),
    };

    const fit = new FitAddon();
    const search = new SearchAddon();
    searchRef.current = search;
    term.loadAddon(fit);
    term.loadAddon(search);
    const offResults = search.onDidChangeResults((r) => setFindResults(r));
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    fileLinkOpener = (path) => window.open(toolURL("editor", { spaceId, path }), "_blank");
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

    // Rebuild the theme when the shell switches light/dark, or when SinglePane sets the Space's accent (its effect
    // runs after this one, and the Space list can arrive later still).
    const applyTheme = () => {
      const { tokens, mode } = readTokens();
      term.options.theme = buildTheme(tokens, mode);
      decorationsRef.current = searchDecorations(tokens);
    };
    window.addEventListener("melon-theme", applyTheme);
    const accentWatch = new MutationObserver(applyTheme);
    accentWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

    // The shell's cwd (OSC 7) and the Space folder, which relative links and the footer resolve against.
    let cwdNow: string | null = null;
    let rootNow: string | null = null;
    const offOsc7 = term.parser.registerOscHandler(7, (data) => {
      const next = parseOsc7(data);
      if (next) {
        cwdNow = next;
        setCwd(next);
      }
      return true;
    });

    // Scrollback is persisted + replayed by the CORE (keyed by the tab's stable `sid`): it returns the prior output
    // in the pty.create response, which we paint before the fresh shell runs (see connect()).
    let restored = false;

    // file:line detection → open the file in an editor tab.
    const fileLinks: IDisposable = term.registerLinkProvider({
      provideLinks(y, cb) {
        const line = term.buffer.active.getLine(y - 1);
        if (!line) {
          cb(undefined);
          return;
        }
        const links: ILink[] = findFileLinks(line.translateToString(true)).map((l) => ({
          range: { start: { x: l.start + 1, y }, end: { x: l.end, y } },
          text: l.path,
          activate: () =>
            window.open(
              toolURL("editor", { spaceId, path: resolveLinkPath(l.path, cwdNow, rootNow), line: l.line }),
              "_blank",
            ),
        }));
        cb(links.length ? links : undefined);
      },
    });

    // Connection state for restart-on-Return. Declared before the key handler so it can read them; `reconnect` is
    // wired to connect() once that's defined below.
    let disconnected = false;
    let reconnect: () => void = () => {};
    // When ⌘V last pasted through the key handler: a native paste event right after it is the same paste arriving a
    // second time (Edit ▸ Paste or the text field's own paste), so it's dropped.
    let pastedAt = 0;
    hostRef.current?.addEventListener(
      "paste",
      (ev) => {
        if (Date.now() - pastedAt < 1000) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
      },
      true,
    );

    // ⌘-shortcuts handled here (return false → NOT forwarded to the PTY). Everything else, including
    // Ctrl-C/Ctrl-K/arrows, passes straight through to the shell.
    term.attachCustomKeyEventHandler((e) => {
      // After the session ends, plain keystrokes are swallowed and Return restarts in place. ⌘-shortcuts keep working
      // so the last output can still be searched and copied.
      if (disconnected && !e.metaKey) {
        if (e.type === "keydown" && e.key === "Enter") reconnect();
        return false;
      }
      const word = e.type === "keydown" ? altArrowSequence(e, APPLE) : null;
      if (word) {
        e.preventDefault();
        term.input(word);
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
        // Paste: read the clipboard ourselves and write into the PTY. (The native Edit▸Paste path is unreliable for
        // xterm; doing it here + ACCEPT_ALL clipboard perms on internal views makes it work.) Returning false stops
        // xterm from also inserting the keystroke.
        case "v":
          // Handled here, so mark it: otherwise the unused key went on to the app's Edit ▸ Paste, which pasted into
          // xterm's text field a second time (⌘V pasted twice).
          e.preventDefault();
          e.stopPropagation();
          pastedAt = Date.now();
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
          return false; // handled by the window listener below, which also covers focus outside xterm
        default:
          return true;
      }
    });

    // Copy-on-select (like tmux / Linux terminals): selecting text copies it immediately, so it works even though the
    // native Edit▸Copy menu intercepts ⌘C (xterm's selection isn't a DOM selection the browser's Copy() can see). ⌘V /
    // right-click paste from the clipboard. Find moves the selection too; that must not overwrite the clipboard.
    term.onSelectionChange(() => {
      if (findOpenRef.current) return;
      const sel = term.getSelection();
      if (sel) void navigator.clipboard.writeText(sel).catch(() => {});
    });

    let disposed = false;
    let unsub: (() => void) | null = null;
    let unsubClose: (() => void) | null = null;
    let termId: string | null = null;
    let firstConnect = true;
    let connected = false; // gates the first PTY connect on real layout + a measured font (startWhenReady)
    let closedId: string | null = null;
    let lastExit: { id: string; code: number } | null = null;
    let connFailed: string | undefined;
    let remote = false; // the session's shell is ssh, known once pty.create answers
    let liveTimer: ReturnType<typeof setTimeout> | null = null;

    const markLive = () => {
      if (liveTimer) clearTimeout(liveTimer);
      liveTimer = null;
      setPhase((p) => (p.kind === "connecting" ? { kind: "live" } : p));
    };

    // The branch in the footer. This origin can't call git.*, but it can read `.git/HEAD` at the Space root, which is
    // all the footer needs. A worktree (where `.git` is a file) or a non-repo simply shows no branch.
    const readBranch = () => {
      void client
        .call("fs.read", { spaceId, path: ".git/HEAD" })
        .then((r) => {
          if (!disposed) setBranch(parseGitHead(r.content));
        })
        .catch(() => {
          if (!disposed) setBranch(null);
        });
    };
    let branchTimer: ReturnType<typeof setTimeout> | null = null;

    // Forward typed input to the current PTY. Registered ONCE: the Terminal persists across reconnects, so it reads
    // the live `termId` and always targets the active session (no stacked/duplicate handlers). While disconnected
    // `termId` is null, so input is dropped (Return-to-restart is handled in the key handler).
    // Another client (a phone) sized the shared PTY to itself. Take the size back as soon as this terminal is used
    // again, so whoever is typing always has a terminal that fits.
    // Until then this terminal shows the grid the shell was laid out for (the other device's size), not its own: a prompt
    // redrawn for another width, drawn on this one, lands in the wrong cells (PowerShell's line editor most of all).
    let foreignSize = false;
    // The sizes this terminal sent a moment ago: their echoes are its own, not another device's.
    const sent = new Map<string, number>();
    const sendSize = () => {
      if (!termId) return;
      sent.set(`${term.cols}x${term.rows}`, Date.now());
      void client.call("pty.resize", { id: termId, cols: term.cols, rows: term.rows }).catch(() => {});
    };
    const reclaimSize = () => {
      if (!foreignSize || !termId) return;
      foreignSize = false;
      fit.fit();
      sendSize();
    };
    // While replayed output is parsed, xterm answers the terminal queries inside it (device attributes, cursor
    // position…): those answers must not reach the shell as if typed.
    let replaying = 0;
    const replay = (data: string) => {
      replaying++;
      term.write(data, () => {
        replaying--;
      });
    };
    term.onData((d) => {
      if (replaying) return;
      reclaimSize();
      if (termId) client.sendStream(termId, d);
      // A command may have switched branch. Remote spaces skip this: each read is an ssh round trip.
      if (d.includes("\r") && !remote) {
        if (branchTimer) clearTimeout(branchTimer);
        branchTimer = setTimeout(readBranch, 1500);
      }
    });
    term.onTitleChange((t) => {
      if (t) document.title = isConsolePathTitle(t) ? tr("Terminal") : t;
    }); // OSC 0/2 → tab title

    const offResized = client.on("pty.resized", (p) => {
      if (disposed || p.id !== termId) return;
      const mine = (sent.get(`${p.cols}x${p.rows}`) ?? 0) > Date.now() - 3000;
      if (mine) return;
      // Taking the size back at once would fight a device that is being typed on right now: follow it until this
      // terminal is used again.
      foreignSize = p.cols !== term.cols || p.rows !== term.rows;
      // A grid wider than this window can show would run off the edge, unreadable: take the size back at once instead
      // of following it. A taller one is followed but pinned to the bottom (see .term-host), so the prompt and the
      // newest output stay in view and only the oldest lines are cut off at the top.
      const fits = fit.proposeDimensions();
      if (foreignSize && fits && p.cols > fits.cols) {
        foreignSize = false;
        fit.fit();
        sendSize();
        return;
      }
      if (foreignSize && p.cols >= 2 && p.rows >= 1) term.resize(p.cols, p.rows);
    });
    // Coming back to this window counts as using it.
    const onWindowFocus = () => {
      if (hostRef.current?.contains(document.activeElement)) reclaimSize();
    };
    window.addEventListener("focus", onWindowFocus);
    // Remote (ssh) sessions auto-reconnect in the Core; surface that as a small non-blocking badge.
    const offStatus = client.on("pty.status", (p) => {
      if (disposed || !statusMatches(p, termId, sid)) return;
      if (p.state === "connected") markLive();
      if (p.state === "failed") connFailed = p.error?.message ?? "";
      setConnStatus(p.state === "reconnecting" || p.state === "failed" ? p : null);
    });
    // The Space's connection came back after this terminal gave up reconnecting (a long drop, a sleep): start the
    // shell again without being asked.
    let spaceState: string | undefined;
    const offRemote = client.on("remote.status", (p) => {
      const state = p.spaces.find((s) => s.spaceId === spaceId)?.state;
      const back = state === "connected" && spaceState !== undefined && spaceState !== "connected";
      spaceState = state;
      if (back && !disposed && disconnected && connFailed !== undefined) reconnect();
    });
    // This view's own link to the Core dropped and came back: output sent meanwhile never reached it. Repaint from the
    // terminal's scrollback (the Core keeps it), or start over in place when the terminal is gone (the Core restarted;
    // the stable sid brings a remote shell, or a local one's saved output, back).
    let downlinkDropped = false;
    const offDownlink = client.onStatus((up) => {
      if (!up) {
        downlinkDropped = true;
        return;
      }
      if (!downlinkDropped || disposed) return;
      downlinkDropped = false;
      const id = termId;
      if (!id || disconnected) return;
      sent.set(`${term.cols}x${term.rows}`, Date.now());
      void client
        .call("pty.attach", { id, cols: term.cols, rows: term.rows })
        .then((s) => {
          if (disposed || termId !== id) return;
          term.reset();
          replay(s.scrollback);
        })
        .catch(() => {
          if (!disposed && termId === id) reconnect();
        });
    });
    // `pty.exited` is sent just before the stream closes, so the close handler normally has the code already. If it
    // does arrive second, update the card. Not in the typed event map until @melon/rpc-protocol's dist is rebuilt.
    const offExited = (
      client as unknown as {
        on(event: string, handler: (p: { id: string; exitCode: number }) => void): () => void;
      }
    ).on("pty.exited", (p) => {
      if (disposed) return;
      lastExit = { id: p.id, code: p.exitCode };
      if (p.id === closedId) {
        setPhase(
          closedPhase({
            remote,
            exitCode: p.exitCode,
            failed: connFailed !== undefined,
            message: connFailed || undefined,
          }),
        );
      }
    });

    // Connect (or reconnect) the PTY. A session can end at any time, and a remote one can drop; either way the card
    // over the output says why and Return (or its button) starts over in place, so a terminal is never silently dead.
    // Each connect() supersedes the one before it: a slow earlier pty.create that resolves late must not subscribe its
    // stream a second time (every byte of output would be written twice: "cd" typed, "ccdd" shown).
    let connectGen = 0;
    const connect = () => {
      const gen = ++connectGen;
      disconnected = false;
      closedId = null;
      connFailed = undefined;
      unsub?.();
      unsubClose?.();
      setConnStatus(null);
      setPhase({ kind: "connecting" });
      sent.set(`${term.cols}x${term.rows}`, Date.now());
      void client
        .call("pty.create", { spaceId, cols: term.cols, rows: term.rows, sid, warm: true })
        .then((created) => {
          if (disposed || gen !== connectGen) return;
          unsub?.();
          unsubClose?.();
          termId = created.id;
          rootNow = created.cwd;
          remote = created.shell.startsWith("ssh ");
          setSession({ cwd: created.cwd, shell: created.shell });
          readBranch();
          // Paint the Core-persisted history before live output, on the FIRST connect only (a reconnect already shows
          // it). The fresh shell's prompt then appends below the restored buffer.
          if (firstConnect && created.scrollback) {
            replay(created.scrollback);
            // Visually separate the recovered buffer from the live session that resumes below.
            term.writeln(`\r\n\x1b[90m──────── ${tr("session recovered · new output below")} ────────\x1b[0m`);
            restored = true;
            markLive();
          }
          // A shell that was already waiting: its prompt is here now, as live output.
          if (created.warmOutput) {
            term.write(created.warmOutput);
            markLive();
          }
          unsub = client.onStream(created.id, (data) => {
            markLive();
            term.write(data);
          });
          unsubClose = client.onStreamClose(created.id, () => {
            disconnected = true;
            closedId = created.id;
            termId = null;
            if (liveTimer) clearTimeout(liveTimer);
            setPhase(
              closedPhase({
                remote,
                exitCode: lastExit?.id === created.id ? lastExit.code : null,
                failed: connFailed !== undefined,
                message: connFailed || undefined,
              }),
            );
          });
          // Don't re-run the launch command when the session is being REVIVED (its output is already in the restored
          // buffer), only on the very first open.
          if (firstConnect && !restored) {
            // Enter is "\r": a Windows shell leaves "\n" sitting on the line.
            const send = (run: string | null) => run && client.sendStream(created.id, run + "\r");
            if (command) send(command);
            else if (ticket) void client.call("pty.takeCommand", { ticket }).then((r) => send(r.command), () => {});
          }
          firstConnect = false;
          // A silent shell must not leave the connecting state up. A remote one gets longer: ssh can take a while.
          liveTimer = setTimeout(markLive, remote ? 15000 : 3000);
          // Ensure the PTY winsize matches the grid we actually rendered at (belt-and-suspenders after a
          // recovery/reconnect) so the shell wraps at the right column.
          sendSize();
        })
        .catch((e) => {
          if (disposed || gen !== connectGen) return;
          disconnected = true;
          setPhase({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        });
    };
    reconnect = () => {
      // Leave a dead TUI's alternate screen and hidden cursor behind before the new shell's prompt.
      term.write("\x1b[?1049l\x1b[?25h\x1b[0m\r\n");
      connect();
      term.focus();
    };
    reconnectRef.current = () => reconnect();

    // xterm fits to a WHOLE number of rows, leaving a few leftover pixels at the bottom. The surface behind it is the
    // terminal's own color, so that gap is invisible and the bottom line is never clipped.
    // The fit only happens when the grid would actually change, so a resize that stays within one cell repaints
    // nothing and doesn't send the shell a SIGWINCH.
    const reflow = () => {
      if (disposed || !hostRef.current || hostRef.current.clientHeight < 4 || hostRef.current.clientWidth < 20) return;
      // Following another device's size: this window's own size waits until the terminal is used again.
      if (foreignSize) return;
      const next = fit.proposeDimensions();
      if (!next || !Number.isFinite(next.cols) || !Number.isFinite(next.rows)) return;
      if (next.cols === term.cols && next.rows === term.rows) return;
      fit.fit();
      sendSize();
    };
    // Reflow only once the size SETTLES (a short debounce): during a drag the grid stays put and is simply clipped or
    // backed by the surface color, then snaps once to the final size, instead of re-wrapping every frame.
    // Defer the first fit + PTY connect until the host has real layout AND the monospace font is measured. xterm
    // derives its column count from the measured cell width; fitting before the font loads (or before flex layout
    // gives the host a width) computes a too-wide cell → far too few columns, so the recovered scrollback and the
    // first prompt wrap every couple of characters. Driven from rAF, the ResizeObserver, and re-show, whichever sizes
    // the host first.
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
      }, 80);
    };
    const ro = new ResizeObserver(scheduleReflow);
    ro.observe(hostRef.current);
    // The engine keeps this WebContents mounted on tab switch (no detach), but a redraw + refocus on re-show is still
    // nice. The find bar keeps the focus if it's open.
    const onVisible = () => {
      if (document.visibilityState === "visible")
        requestAnimationFrame(() => {
          if (!connected) startWhenReady();
          else {
            reflow();
            readBranch();
          }
          if (!findOpenRef.current) term.focus();
        });
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);
    // ⌘F wherever the focus is. Capture, so it also fires from the find field and before the page default.
    const onFindKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openFindRef.current();
      }
    };
    window.addEventListener("keydown", onFindKey, true);

    return () => {
      disposed = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      if (liveTimer) clearTimeout(liveTimer);
      if (branchTimer) clearTimeout(branchTimer);
      ro.disconnect();
      accentWatch.disconnect();
      window.removeEventListener("melon-theme", applyTheme);
      window.removeEventListener("keydown", onFindKey, true);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
      fileLinks.dispose();
      offOsc7.dispose();
      offResults.dispose();
      unsub?.();
      unsubClose?.();
      offStatus();
      offRemote();
      offExited();
      offDownlink();
      offResized();
      window.removeEventListener("focus", onWindowFocus);
      term.dispose();
      termRef.current = null;
      reconnectRef.current = () => {};
      if (window.__melonTerm) delete window.__melonTerm;
      // Intentionally NOT killing the PTY: it survives the view (resource, §1.3).
    };
  }, [client, spaceId, command, ticket, sid]);

  const runFind = (text: string) => {
    const s = searchRef.current;
    const decorations = decorationsRef.current ?? undefined;
    if (!s) return;
    if (!text) {
      s.clearDecorations();
      termRef.current?.clearSelection();
      setFindResults(null);
      return;
    }
    s.findNext(text, { decorations, incremental: true });
  };
  const step = (back: boolean) => {
    const s = searchRef.current;
    if (!s || !findText) return;
    const decorations = decorationsRef.current ?? undefined;
    if (back) s.findPrevious(findText, { decorations });
    else s.findNext(findText, { decorations });
  };
  const closeFind = () => {
    setFindOpen(false);
    searchRef.current?.clearDecorations();
    termRef.current?.clearSelection();
    termRef.current?.focus();
  };

  if (!spaceId)
    return (
      <div className="pane">
        <div className="mln-empty">
          <span className="mln-empty__icon">
            <LineIcon name="folder" size={20} />
          </span>
          <div className="mln-empty__title">{tr("No folder for this Space")}</div>
          <div className="mln-empty__hint">{tr("The terminal opens in the Space's folder. Add one to this Space to use it.")}</div>
        </div>
      </div>
    );

  const root = session?.cwd ?? space?.folder?.path ?? null;
  const shownCwd = cwd ?? root;
  const shell = session?.shell ?? (hostName ? `ssh ${hostName}` : "");
  const shellName = shellLabel(shell);
  const state = footerState(phase, connStatus);
  const badge = statusLabel(connStatus);
  // The branch is read at the Space root, so it only applies while the shell is inside that root.
  const showBranch = !!branch && (!cwd || !root || root === "~" || isInside(cwd, root));
  const filesDir = cwd ? spaceRelative(cwd, root) : undefined;
  const exit = phase.kind === "exited" ? exitSummary(phase.code) : null;

  return (
    <div className="pane term">
      <div
        className="term-surface"
        onMouseDown={(e) => {
          // A click on the padding still means "the terminal". Cards and the find bar keep their own focus.
          if (e.target === e.currentTarget) termRef.current?.focus();
        }}
      >
        <div ref={hostRef} className="term-host" />

        {phase.kind === "connecting" && (
          <div className="term-connecting" aria-hidden={!hostName}>
            {hostName ? (
              <span className="term-connecting__label" role="status">
                <LineIcon name="spinner" size={14} className="term-spin" />{tr("Connecting to {hostName}", { hostName })}</span>
            ) : (
              <>
                <span className="mln-skeleton" style={{ width: 220 }} />
                <span className="mln-skeleton" style={{ width: 140 }} />
              </>
            )}
          </div>
        )}

        {findOpen && (
          <div className="term-find mln-pop" role="search">
            <LineIcon name="search" size={14} className="term-find__icon" />
            <input
              ref={findInputRef}
              autoFocus
              value={findText}
              placeholder={tr("Find")}
              aria-label={tr("Find in scrollback")}
              spellCheck={false}
              onChange={(e) => {
                setFindText(e.target.value);
                runFind(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  step(e.shiftKey);
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeFind();
                }
              }}
            />
            <span className="term-find__count" aria-live="polite">
              {findCountLabel(findText, findResults)}
            </span>
            <button
              className="term-find__btn"
              title={tr("Previous (Shift Return)")}
              aria-label={tr("Previous")}
              onClick={() => step(true)}
            >
              <LineIcon name="up" size={14} />
            </button>
            <button className="term-find__btn" title={tr("Next (Return)")} aria-label={tr("Next")} onClick={() => step(false)}>
              <LineIcon name="down" size={14} />
            </button>
            <button className="term-find__btn" title={tr("Close (Escape)")} aria-label={tr("Close")} onClick={closeFind}>
              <LineIcon name="close" size={14} />
            </button>
          </div>
        )}

        {badge && phase.kind === "live" && (
          <div className={`term-badge ${badge.tone}`} role="status" aria-live="polite">
            {connStatus?.state === "reconnecting" && <LineIcon name="spinner" size={12} className="term-spin" />}
            {badge.text}
          </div>
        )}

        {exit && (
          <TermCard
            icon="check"
            tone={exit.failed ? "bad" : "plain"}
            title={tr("Process exited")}
            detail={exit.text}
            action={tr("Restart")}
            onAction={() => reconnectRef.current()}
          />
        )}
        {phase.kind === "disconnected" && (
          <TermCard
            icon="unplug"
            tone="bad"
            title={hostName ? tr("Disconnected from {hostName}", { hostName }) : tr("Disconnected")}
            detail={phase.message || tr("The connection to the server was lost.")}
            action={tr("Reconnect")}
            onAction={() => reconnectRef.current()}
          />
        )}
        {phase.kind === "error" && (
          <TermCard
            icon="warning"
            tone="bad"
            title={tr("The terminal could not start")}
            detail={phase.message}
            action={tr("Try again")}
            onAction={() => reconnectRef.current()}
          />
        )}
      </div>

      <footer className="term-foot">
        {shownCwd && (
          <button
            className="term-foot__item term-foot__cwd"
            title={tr("{shownCwd}\nOpen in Files", { shownCwd })}
            onClick={() => window.open(toolURL("files", { spaceId, dir: filesDir }), "_blank")}
          >
            <LineIcon name="folder" size={12} />
            <span className="term-foot__text">{displayCwd(shownCwd, root)}</span>
          </button>
        )}
        {showBranch && (
          <button
            className="term-foot__item term-foot__branch"
            title={tr("On {branch}\nOpen Git", { branch })}
            onClick={() => window.open(toolURL("git", { spaceId }), "_blank")}
          >
            <LineIcon name="branch" size={12} />
            <span className="term-foot__text">{branch}</span>
          </button>
        )}
        <span className="term-foot__spacer" />
        <span className="term-foot__state" title={shell || undefined}>
          {shellName && <span className="term-foot__shell">{shellName}</span>}
          <span className={`term-foot__dot ${state.tone}`} />
          {state.label}
        </span>
      </footer>
      <style>{CSS}</style>
    </div>
  );
}

/** The card over the output when a session is no longer running. The last output stays readable above it. */
/** Where an OSC 8 hyperlink goes; set by the pane so file links open in its Space's editor. */
let fileLinkOpener: ((path: string) => void) | null = null;
function openTerminalHyperlink(uri: string): void {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return;
  }
  if (u.protocol === "http:" || u.protocol === "https:") window.open(u.href, "_blank");
  else if (u.protocol === "file:" && fileLinkOpener) fileLinkOpener(decodeURIComponent(u.pathname));
}

/** "host: host: Permission denied" → "host: Permission denied" (the connection and the SSH error both name the host). */
function dedupeHost(s: string): string {
  const m = /^([^:\s]+): \1: /.exec(s);
  return m ? s.slice(m[1]!.length + 2) : s;
}

function TermCard(props: {
  icon: "check" | "unplug" | "warning";
  tone: "plain" | "bad";
  title: string;
  detail: string;
  action: string;
  onAction: () => void;
}): ReactNode {
  return (
    <div className={`term-card ${props.tone}`} role="status">
      <span className="term-card__icon">
        <LineIcon name={props.icon} size={16} />
      </span>
      <span className="term-card__copy">
        <span className="term-card__title">{props.title}</span>
        {/* The whole reason, wrapped and selectable (it used to be cut to one line, hiding why). */}
        <span className="term-card__detail" title={props.detail}>
          {dedupeHost(props.detail)}
        </span>
      </span>
      <button className="mln-btn mln-btn--primary term-card__btn" title={tr("Return")} onClick={props.onAction}>
        <LineIcon name="restart" size={14} />
        {props.action}
      </button>
    </div>
  );
}

const CSS = `
.term{width:100%;container-type:size}
/* The fit addon measures the host's computed height, which includes padding under border-box: the padding has to live
   on the surface around the host. The right side is 2px + xterm's 10px scrollbar gutter, so text sits 12px from the edge. */
/* xterm's own sheet paints this black; it shows below the last row where the rows don't fill the height. */
.term-host .xterm .xterm-viewport{background-color:transparent}
.term-surface{position:relative;flex:1;min-height:0;padding-block: 12px 4px; padding-inline: 12px 2px;background:var(--bg)}
.term-host{width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end}
.term-host .xterm{height:100%}
.term-host .xterm-scrollable-element>.scrollbar>.slider{border:3px solid transparent;border-radius:8px;background-clip:content-box!important}
.term-connecting{position:absolute;top:14px;inset-inline-start:12px;display:flex;flex-direction:column;gap:9px;pointer-events:none;animation:term-fade .16s var(--ease) .18s both}
.term-connecting__label{display:inline-flex;align-items:center;gap:7px;color:var(--text-muted);font-size:12px}
@keyframes term-fade{from{opacity:0}}
.term-spin{animation:term-spin .8s linear infinite}
@keyframes term-spin{to{transform:rotate(360deg)}}

.term-find{position:absolute;top:8px;inset-inline-end:18px;z-index:5;display:flex;align-items:center;gap:2px;height:36px;padding-block: 0 0; padding-inline: 10px 4px;width:min(320px,calc(100% - 36px))}
.term-find__icon{color:var(--text-faint);margin-inline-end:6px}
.term-find input{flex:1;min-width:40px;height:26px;background:transparent;border:0;outline:0;color:var(--text);font:13px/1 var(--font-ui)}
.term-find input::placeholder{color:var(--text-faint)}
.term-find__count{margin:0 6px;color:var(--text-muted);font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums}
.term-find__btn{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease),transform var(--dur) var(--ease)}
.term-find__btn:hover{background:var(--bg-hover);color:var(--text)}
.term-find__btn:active{transform:scale(.94)}
.term-find__btn:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}

.term-badge{position:absolute;bottom:10px;inset-inline-end:18px;z-index:5;display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;background:var(--bg-raised);box-shadow:0 0 0 .5px var(--border-strong),var(--shadow-sm);color:var(--warning);font-size:12px;pointer-events:none}
.term-badge.error{color:var(--danger)}

.term-card{position:absolute;left:50%;bottom:14px;z-index:4;display:flex;align-items:center;gap:12px;width:min(560px,calc(100% - 24px));padding-block: 10px 10px; padding-inline: 12px 10px;border-radius:var(--radius-xl);background:var(--bg-raised);box-shadow:0 0 0 .5px var(--border-strong),var(--shadow-md);transform:translateX(-50%);animation:mln-rise var(--dur) var(--ease)}
.term-card__icon{display:grid;place-items:center;flex:none;width:32px;height:32px;border-radius:10px;background:var(--bg-hover);color:var(--text-muted)}
.term-card.bad .term-card__icon{background:color-mix(in srgb,var(--danger) 14%,transparent);color:var(--danger)}
.term-card__copy{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}
.term-card__title{color:var(--text);font:600 13px/1.3 var(--font-ui)}
.term-card__detail{color:var(--text-muted);font-size:12px;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:6;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text;cursor:text}
.term-card__btn{flex:none}

.term-foot{flex:0 0 25px;display:flex;align-items:center;gap:2px;height:25px;padding-block: 0 0; padding-inline: 6px 8px;border-top:1px solid var(--border-subtle);color:var(--text-faint);font-size:11.5px;overflow:hidden}
.term-foot__item{display:inline-flex;align-items:center;gap:5px;height:21px;min-width:0;padding:0 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.term-foot__item:hover{background:var(--bg-hover);color:var(--text-muted)}
.term-foot__item:active{background:var(--bg-active)}
.term-foot__item:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.term-foot__cwd{flex:0 1 auto}
.term-foot__branch{flex:0 2 auto}
.term-foot__text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.term-foot__spacer{flex:1;min-width:8px}
.term-foot__state{display:inline-flex;align-items:center;gap:6px;flex:none;white-space:nowrap}
.term-foot__shell{margin-inline-end:6px}
.term-foot__dot{width:6px;height:6px;border-radius:50%;background:var(--text-faint)}
.term-foot__dot.ok{background:var(--success)}
.term-foot__dot.busy{background:var(--warning)}
.term-foot__dot.bad{background:var(--danger)}
/* Quiet in tight spots: the footer leaves very short panes, details leave narrow ones. */
@container (max-height: 150px){.term-foot{display:none}}
@container (max-width: 420px){.term-foot__shell,.term-foot__branch{display:none}}
`;
