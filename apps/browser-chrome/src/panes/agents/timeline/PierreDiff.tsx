/**
 * A unified diff drawn by @pierre/diffs (docs/AGENT-SESSIONS.md D6, T3's diff view): Shiki-highlighted, unified or
 * split, one block per file. Loaded on demand (it brings Shiki), with Melon's colours through the library's CSS
 * variables. DiffView falls back to the plain diff while it loads or if it fails.
 */
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { PatchDiff } from "@pierre/diffs/react";

const currentTheme = (): "light" | "dark" => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

/** One patch per file ("diff --git" headers), so each file gets its own header and highlighting. */
export function splitPatch(diff: string): string[] {
  const parts = diff.split(/^(?=diff --git )/m).filter((p) => p.trim());
  return parts.length ? parts : [diff];
}

const VARS = {
  "--diffs-font-family": "var(--font-mono)",
  "--diffs-header-font-family": "var(--font-ui)",
  "--diffs-font-size": "12px",
  "--diffs-line-height": "1.5",
  "--diffs-bg-override": "var(--bg-sunken)",
  "--diffs-bg-context-override": "var(--bg-sunken)",
  "--diffs-bg-addition-override": "var(--diff-add-bg)",
  "--diffs-bg-deletion-override": "var(--diff-del-bg)",
  "--diffs-bg-separator-override": "var(--bg-active)",
} as CSSProperties;

export default function PierreDiff(props: { diff: string; diffStyle: "unified" | "split" }): ReactNode {
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const on = (): void => setTheme(currentTheme());
    window.addEventListener("melon-theme", on);
    return () => window.removeEventListener("melon-theme", on);
  }, []);
  const files = useMemo(() => splitPatch(props.diff), [props.diff]);
  return (
    <div className="ag-pdiff" style={VARS}>
      {files.map((patch, i) => (
        <PatchDiff
          key={i}
          patch={patch}
          disableWorkerPool
          options={{
            diffStyle: props.diffStyle,
            themeType: theme,
            overflow: "wrap",
            hunkSeparators: "line-info",
            lineDiffType: "word",
          }}
        />
      ))}
    </div>
  );
}
