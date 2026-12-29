/** Line icons the notes tool adds to the shared set (same 16px grid, 1.6 stroke as WebPanes' ICON). */
import type { ReactNode } from "react";
import { ICON } from "../panes/WebPanes.js";

const EXTRA = {
  folder: "M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
  folderPlus:
    "M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM8 7.5v3.5M6.25 9.25h3.5",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  smile: "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM5.8 9.4c.5.8 1.3 1.2 2.2 1.2s1.7-.4 2.2-1.2M6 6.4v.1M10 6.4v.1",
  importFile: "M4 2.5h5.5l3 3v8H4zM9.5 2.5v3h3M8.2 7v4.5M6.2 9.5l2 2 2-2",
  menu: "M3 4.5h10M3 8h10M3 11.5h10",
} as const;

export type NoteIconName = keyof typeof ICON | keyof typeof EXTRA;

export function NIcon(props: { name: NoteIconName; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16;
  const d = (EXTRA as Record<string, string>)[props.name] ?? (ICON as Record<string, string>)[props.name] ?? "";
  const dots = props.name === "more";
  return (
    <svg
      className={props.name === "chevron" || props.name === "back" ? `dir-icon ${props.className ?? ""}` : props.className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={dots ? 2.4 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      <path d={d} />
    </svg>
  );
}
