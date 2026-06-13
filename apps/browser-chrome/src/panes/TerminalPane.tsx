/**
 * Terminal pane — xterm.js bound to a Core PTY over raw streams (PLAN.md §9.2). The PTY is a
 * Core-owned resource: closing this view detaches it but does NOT kill it (§1.3).
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import type { TerminalSession } from "@melon/types";
import { paneParams } from "./util.js";

// A VSCode-grade dark palette so TUIs (Claude, vim, htop…) render with correct, vivid ANSI colors.
const THEME = {
  background: "#1a1b1e", foreground: "#e6e7ea", cursor: "#e6e7ea", cursorAccent: "#1a1b1e",
  selectionBackground: "#3a4a63",
  black: "#2a2c31", red: "#ff5c57", green: "#5af78e", yellow: "#f3f99d", blue: "#57c7ff",
  magenta: "#ff6ac1", cyan: "#9aedfe", white: "#d7dae0",
  brightBlack: "#686a6f", brightRed: "#ff5c57", brightGreen: "#5af78e", brightYellow: "#f3f99d",
  brightBlue: "#57c7ff", brightMagenta: "#ff6ac1", brightCyan: "#9aedfe", brightWhite: "#f1f1f0",
};

export function TerminalPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, command } = paneParams(props);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!spaceId || !hostRef.current) return;
    const term = new Terminal({
      fontSize: 13,
      // A LITERAL font stack — xterm measures the font on a canvas, where CSS var() does NOT resolve
      // (the previous `var(--font-mono)` silently fell back to a default → the "weird font").
      fontFamily: '"SFMono-Regular", "SF Mono", Menlo, Monaco, "JetBrains Mono", "Cascadia Code", "Courier New", monospace',
      fontWeight: "400",
      fontWeightBold: "600",
      lineHeight: 1.2,
      letterSpacing: 0,
      theme: THEME,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 10000,
      macOptionIsMeta: true,        // ⌥ acts as Meta — essential for shells / TUIs like Claude
      macOptionClickForcesSelection: true,
      allowProposedApi: true,
      drawBoldTextInBrightColors: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    // Fit AFTER layout settles (open() inside a freshly-shown pane can measure 0×0 → wrong size).
    requestAnimationFrame(() => { fit.fit(); term.focus(); });

    let disposed = false;
    let unsub: (() => void) | null = null;
    let termId: string | null = null;

    void client
      .call("pty.create", { spaceId, cols: term.cols, rows: term.rows })
      .then((session: TerminalSession) => {
        if (disposed) return;
        termId = session.id;
        unsub = client.onStream(session.id, (data) => term.write(data));
        term.onData((d) => client.sendStream(session.id, d));
        if (command) client.sendStream(session.id, command + "\n");
      })
      .catch((e) => term.writeln(`\r\n[failed to start terminal: ${String(e)}]`));

    // Re-fit + push the new size to the PTY (and redraw). Used on container resize AND whenever the
    // tab becomes visible again — switching away/back used to leave xterm at a stale size so the TUI
    // looked broken until you manually resized the window.
    const reflow = () => {
      if (disposed || !hostRef.current || hostRef.current.clientHeight < 2) return;
      fit.fit();
      term.refresh(0, term.rows - 1);
      if (termId) void client.call("pty.resize", { id: termId, cols: term.cols, rows: term.rows });
    };

    const ro = new ResizeObserver(reflow);
    ro.observe(hostRef.current);

    // When the engine re-shows this tab's WebContents (switch back), the element size is unchanged so
    // the ResizeObserver won't fire — but xterm still needs a refit/redraw + focus.
    const onVisible = () => { if (document.visibilityState === "visible") requestAnimationFrame(() => { reflow(); term.focus(); }); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);

    return () => {
      disposed = true;
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
      unsub?.();
      term.dispose();
      // Intentionally NOT killing the PTY — it survives the view (resource, §1.3).
    };
  }, [client, spaceId, command]);

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>Terminal needs a folder-backed Space.</div></div>;
  return (
    <div className="pane" onMouseDown={() => hostRef.current?.querySelector("textarea")?.focus()}>
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, padding: 6 }} />
    </div>
  );
}
