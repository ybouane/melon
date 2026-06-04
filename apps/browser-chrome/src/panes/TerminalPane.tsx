/**
 * Terminal pane — xterm.js bound to a Core PTY over raw streams (PLAN.md §9.2). The PTY is a
 * Core-owned resource: closing this view detaches it but does NOT kill it (§1.3).
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@commander/client";
import type { TerminalSession } from "@commander/types";
import { paneParams } from "./util.js";

export function TerminalPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, command } = paneParams(props);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!spaceId || !hostRef.current) return;
    const term = new Terminal({
      fontSize: 12,
      fontFamily: 'var(--font-mono), "SF Mono", monospace',
      theme: { background: "#1a1b1e", foreground: "#e6e7ea" },
      cursorBlink: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    fit.fit();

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

    const ro = new ResizeObserver(() => {
      fit.fit();
      if (termId) void client.call("pty.resize", { id: termId, cols: term.cols, rows: term.rows });
    });
    ro.observe(hostRef.current);

    return () => {
      disposed = true;
      ro.disconnect();
      unsub?.();
      term.dispose();
      // Intentionally NOT killing the PTY — it survives the view (resource, §1.3).
    };
  }, [client, spaceId, command]);

  if (!spaceId) return <div className="pane"><div className="muted" style={{ padding: 12 }}>Terminal needs a folder-backed Space.</div></div>;
  return (
    <div className="pane">
      <div ref={hostRef} style={{ flex: 1, minHeight: 0, padding: 6 }} />
    </div>
  );
}
