/**
 * The workspace tools: each a page of the web app on its own origin, `melon://<kind>/`. The kinds are those of
 * apps/browser-chrome/src/toolUrl.ts. A tool's Space is its tab's context, never part of its address.
 */
export const TOOLS = [
  { kind: "terminal", name: "Terminal", icon: "terminal" },
  { kind: "agents", name: "Agent", icon: "sparkles" },
  { kind: "editor", name: "Editor", icon: "doc.text" },
  { kind: "files", name: "Files", icon: "folder" },
  { kind: "git", name: "Git", icon: "arrow.triangle.branch" },
  { kind: "search", name: "Search", icon: "magnifyingglass" },
  { kind: "notes", name: "Notes", icon: "note.text" },
  { kind: "tasks", name: "Tasks", icon: "checklist" },
  // Opened from their own flows or a melon:// address, never listed in the command bar (TabModel.swift:590-593; the
  // names and icons of ContentTopBar.swift:241-247,425-440, its fallbacks for the last three).
  { kind: "activity", name: "Activity", icon: "waveform.path.ecg" },
  { kind: "screenshot", name: "Screenshot", icon: "camera" },
  { kind: "videostudio", name: "Videostudio", icon: "video" },
  { kind: "preview", name: "Preview", icon: "wrench.and.screwdriver" },
  { kind: "docs", name: "Docs", icon: "wrench.and.screwdriver" },
  { kind: "logs", name: "Logs", icon: "wrench.and.screwdriver" },
] as const;

export type ToolKind = (typeof TOOLS)[number]["kind"];

export const isToolURL = (url: string) => url.startsWith("melon:");

export const toolFor = (url: string) => TOOLS.find((t) => url.startsWith(`melon://${t.kind}/`));

/** A new tool tab's address. Each terminal tab is its own shell session. */
export const toolURL = (kind: ToolKind) =>
  kind === "terminal" ? `melon://terminal/?sid=${crypto.randomUUID()}` : `melon://${kind}/`;

// Melon's own pages are Chrome's pages here (history, bookmarks, the password manager); settings is the shell's panel.
const INTERNAL: Record<string, string> = {
  "melon://history": "chrome://history",
  "melon://bookmarks": "chrome://bookmarks",
  "melon://passwords": "chrome://password-manager",
  "melon://downloads": "chrome://downloads",
};
export const internalPage = (url: string): string | "settings" | "start" | undefined => {
  const key = url.replace(/\/+$/, "").toLowerCase();
  if (key === "melon://settings") return "settings";
  if (key === "melon://start") return "start";
  return INTERNAL[key];
};
/** A tab on Melon's start page: the shell draws it, no page is made for it (as macOS's EmptyContentView/StartPage). */
export const isStartURL = (url: string) => internalPage(url) === "start";
