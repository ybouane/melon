/**
 * The one line-icon set for the Files and Editor tools: 16px, 1.6 stroke, round caps. File types get a shape per
 * family and a restrained tint (the `fx-fam-*` classes in filesCss.ts), so a folder full of files reads calmly.
 */
import type { ReactNode } from "react";
import { familyOf, type Family } from "./filesModel.js";

const PATHS: Record<string, ReactNode> = {
  back: <path d="M15 6l-6 6 6 6" />,
  forward: <path d="M9 6l6 6-6 6" />,
  up: <path d="M12 19V6M6.5 11.5L12 6l5.5 5.5" />,
  chevron: <path d="M9.5 6.5L15 12l-5.5 5.5" />,
  chevronDown: <path d="M6.5 9.5L12 15l5.5-5.5" />,
  sortAsc: <path d="M12 18V7M7.5 11.5L12 7l4.5 4.5" />,
  sortDesc: <path d="M12 6v11M7.5 12.5L12 17l4.5-4.5" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20 20l-4.3-4.3" />
    </>
  ),
  close: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  list: <path d="M8.5 6.5H20M8.5 12H20M8.5 17.5H20M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />,
  grid: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </>
  ),
  sort: <path d="M4 7h16M7 12h10M10 17h4" />,
  plus: <path d="M12 5v14M5 12h14" />,
  more: (
    <>
      <circle cx="5.5" cy="12" r="0.9" fill="currentColor" />
      <circle cx="12" cy="12" r="0.9" fill="currentColor" />
      <circle cx="18.5" cy="12" r="0.9" fill="currentColor" />
    </>
  ),
  refresh: <path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v4.5h-4.5" />,
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M14.5 4.5v15" />
    </>
  ),
  open: <path d="M13.5 5H19v5.5M19 5l-8 8M10 5.5H7a2 2 0 0 0-2 2V17a2 2 0 0 0 2 2h9.5a2 2 0 0 0 2-2v-3" />,
  reveal: (
    <>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2.2h7.2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      <path d="M12 16v-4.5M9.8 13.7L12 11.5l2.2 2.2" />
    </>
  ),
  download: <path d="M12 4.5v10.5M7.5 10.5L12 15l4.5-4.5M5 19.5h14" />,
  upload: <path d="M12 15.5V5M7.5 9.5L12 5l4.5 4.5M5 19.5h14" />,
  newFile: (
    <>
      <path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z" />
      <path d="M13.5 3.5V9H19M12 12v5M9.5 14.5h5" />
    </>
  ),
  newFolder: (
    <>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2.2h7.2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      <path d="M12 11v5M9.5 13.5h5" />
    </>
  ),
  check: <path d="M5.5 12.5l4.2 4.2L18.5 8" />,
  warning: (
    <>
      <path d="M12 4.5L21 19.5H3z" />
      <path d="M12 10.5v4M12 17h.01" />
    </>
  ),
  error: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4.5M12 15.8h.01" />
    </>
  ),
  lock: (
    <>
      <rect x="5.5" y="10.5" width="13" height="9" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  edit: <path d="M4.5 19.5l1-3.8L16 5.2a1.8 1.8 0 0 1 2.6 0l.2.2a1.8 1.8 0 0 1 0 2.6L8.3 18.5z" />,
  split: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M12 4.5v15" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  // File families
  folder: (
    <path
      d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2.2h7.2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"
      fill="currentColor"
      fillOpacity="0.14"
    />
  ),
  file: (
    <>
      <path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z" />
      <path d="M13.5 3.5V9H19" />
    </>
  ),
  code: (
    <>
      <path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z" />
      <path d="M13.5 3.5V9H19M10 12.5l-2 2 2 2M14 12.5l2 2-2 2" />
    </>
  ),
  doc: (
    <>
      <path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z" />
      <path d="M13.5 3.5V9H19M8.5 13h7M8.5 16.5h5" />
    </>
  ),
  data: (
    <>
      <path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z" />
      <path d="M13.5 3.5V9H19M10.5 12c-1.2 0-1.2 1-1.2 1.7 0 .8-.3 1.1-1 1.1.7 0 1 .4 1 1.1 0 .8 0 1.6 1.2 1.6M13.5 12c1.2 0 1.2 1 1.2 1.7 0 .8.3 1.1 1 1.1-.7 0-1 .4-1 1.1 0 .8 0 1.6-1.2 1.6" />
    </>
  ),
  image: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="8.8" cy="9.5" r="1.5" />
      <path d="M4 17l4.5-4 3 2.6 3.3-3.3 5.2 4.7" />
    </>
  ),
  media: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M10 9l5 3-5 3z" />
    </>
  ),
  archive: (
    <>
      <rect x="4" y="4.5" width="16" height="5" rx="1.5" />
      <path d="M5.5 9.5V18a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9.5M10 13h4" />
    </>
  ),
};

export function Ico({ name, size = 16 }: { name: string; size?: number }): ReactNode {
  return (
    <svg
      className={name === "chevron" || name === "back" ? "fx-svg dir-icon" : "fx-svg"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name] ?? PATHS.file}
    </svg>
  );
}

/** A file's icon, tinted by family. */
export function FileTypeIcon({
  entry,
  size = 16,
}: {
  entry: { name: string; kind: string };
  size?: number;
}): ReactNode {
  const fam: Family = familyOf(entry);
  return (
    <span className={`fx-ftype fx-fam-${fam}`}>
      <Ico name={fam} size={size} />
    </span>
  );
}
