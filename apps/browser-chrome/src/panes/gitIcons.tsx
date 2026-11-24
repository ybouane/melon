/**
 * The line icons used by the Git and Terminal tools: 16px, 1.6 stroke, one path per icon. `fileIconName` picks the
 * file-type icon for a path.
 */
import type { ReactNode } from "react";

const PATHS = {
  branch:
    "M5 2a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM5 11a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM11 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM5 5v6M11 6c0 2.75-2.5 3.25-6 3.75",
  pull: "M8 2.75v9M4.25 8.25 8 12l3.75-3.75M3.5 14h9",
  push: "M8 13.25v-9M4.25 7.75 8 4l3.75 3.75M3.5 2h9",
  sync: "M13 8a5 5 0 0 1-8.6 3.5L3 10M3 8a5 5 0 0 1 8.6-3.5L13 6M13 2.75V6H9.75M3 13.25V10h3.25",
  plus: "M8 3.25v9.5M3.25 8h9.5",
  minus: "M3.25 8h9.5",
  undo: "M6 3.25 3 6.25l3 3M3.25 6.25h6.5a3.25 3.25 0 0 1 0 6.5H6.5",
  close: "M4 4l8 8M12 4l-8 8",
  check: "M3.25 8.5l3.25 3.25 6.25-7.5",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  search: "M7 2.75a4.25 4.25 0 1 0 0 8.5 4.25 4.25 0 0 0 0-8.5ZM10.25 10.25 13.5 13.5",
  up: "M3.75 10 8 5.75 12.25 10",
  down: "M3.75 6 8 10.25 12.25 6",
  arrowDown: "M8 2.75v10.5M3.75 9 8 13.25 12.25 9",
  left: "M10 3.75 5.75 8 10 12.25",
  right: "M6 3.75 10.25 8 6 12.25",
  arrow: "M3 8h9.5M8.75 4.25 12.5 8l-3.75 3.75",
  file: "M4 2.25h5l3.25 3.25v8.25H4ZM9 2.25V5.5h3.25",
  code: "M4 2.25h5l3.25 3.25v8.25H4ZM9 2.25V5.5h3.25M7 8 5.5 9.75 7 11.5M9.25 8l1.25 1.75-1.25 1.75",
  braces:
    "M6 2.75c-1.5 0-2 .6-2 1.75v1.75c0 .9-.5 1.5-1.25 1.75.75.25 1.25.85 1.25 1.75v1.75c0 1.15.5 1.75 2 1.75M10 2.75c1.5 0 2 .6 2 1.75v1.75c0 .9.5 1.5 1.25 1.75-.75.25-1.25.85-1.25 1.75v1.75c0 1.15-.5 1.75-2 1.75",
  text: "M4 2.25h5l3.25 3.25v8.25H4ZM9 2.25V5.5h3.25M6 8.25h4M6 10.75h4",
  image: "M2.5 3.25h11v9.5h-11ZM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.25 5.75h.01",
  config:
    "M2.75 5h6M12 5h1.25M2.75 11H4M7.25 11h6M10.5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM5.5 9.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z",
  lock: "M3.75 7.25h8.5v6.5h-8.5ZM5.5 7.25V5a2.5 2.5 0 0 1 5 0v2.25",
  archive: "M2.75 3h10.5v3H2.75ZM3.75 6v7h8.5V6M6.5 8.75h3",
  script: "M2.5 3.25h11v9.5h-11ZM5 6.25 7 8l-2 1.75M8.5 10h2.5",
  folder: "M2.25 4.25a1 1 0 0 1 1-1h3l1.5 1.75h5a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1Z",
  restart: "M3 8a5 5 0 1 0 1.6-3.65L3 5.75M3 2.75v3h3",
  unplug: "M6 2.5v3M10 2.5v3M4.5 5.5h7v2.25a3.5 3.5 0 0 1-7 0ZM8 11.25v2.25M2.5 2.5l11 11",
  pr: "M4 2.75a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM4 10.25a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM12 10.25a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM4 5.75v4.5M12 10.25V6.5a2 2 0 0 0-2-2H8M9.75 2.75 8 4.5l1.75 1.75",
  worktree:
    "M8 2.5v4M8 6.5H4.25v2.25M8 6.5h3.75v2.25M4.25 8.75a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM11.75 8.75a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5Z",
  diff: "M3.25 2.5h9.5v11h-9.5ZM8 4.75v3.5M6.25 6.5h3.5M6.25 10.75h3.5",
  warning: "M8 2.75 14 13H2ZM8 6.5v3M8 11.25h.01",
  commit: "M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM1.75 8H5.5M10.5 8h3.75",
  open: "M9.5 2.75h3.75V6.5M13.25 2.75 7.75 8.25M12 9.5v3.75H2.75V4H6.5",
  unified: "M2.5 3h11v10h-11ZM2.5 8h11",
  split: "M2.5 3h11v10h-11ZM8 3v10",
  spinner: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5",
  edit: "M10.5 3.25l2.25 2.25L6 12.25 3 13l.75-3ZM9.25 4.5l2.25 2.25",
  terminal: "M2.5 3h11v10h-11ZM5 6.25 7 8l-2 1.75M8.5 10h2.5",
} as const;

export type IconName = keyof typeof PATHS;

export function LineIcon(props: { name: IconName; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16;
  return (
    <svg
      className={props.className}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none", display: "block" }}
    >
      <path d={PATHS[props.name]} />
    </svg>
  );
}

const BY_EXT: Record<string, IconName> = {};
const assign = (icon: IconName, exts: string): void => {
  for (const e of exts.split(" ")) BY_EXT[e] = icon;
};
assign(
  "code",
  "ts tsx mts cts js jsx mjs cjs swift c h cpp cc cxx hpp m mm rs go py rb php java kt kts scala cs fs lua r dart ex exs erl clj hs ml zig vue svelte astro html htm xml css scss sass less sql graphql gql proto sol",
);
assign("braces", "json jsonc json5 geojson map");
assign("text", "md markdown mdx rst txt log csv tsv tex pdf");
assign("image", "png jpg jpeg gif webp svg ico heic avif bmp tiff");
assign(
  "config",
  "yml yaml toml ini cfg conf env properties plist editorconfig gitignore gitattributes dockerignore npmrc",
);
assign("lock", "lock");
assign("archive", "zip tar gz tgz bz2 xz 7z rar dmg");
assign("script", "sh bash zsh fish ksh ps1 bat cmd");

/** The file-type icon for a path. A trailing slash is an (untracked) folder. */
export function fileIconName(path: string): IconName {
  if (path.endsWith("/")) return "folder";
  const name = (path.split("/").pop() ?? path).toLowerCase();
  if (/^(dockerfile|containerfile|makefile|gnumakefile|procfile)$/.test(name)) return "config";
  if (/(^|[-.])lock(file)?(\.[a-z]+)?$/.test(name)) return "lock";
  const ext = name.includes(".") ? (name.split(".").pop() ?? "") : "";
  return BY_EXT[ext] ?? "file";
}
