/**
 * The workspace tools: each a page of the web app on its own origin, `melon://<kind>/`. The kinds are those of
 * apps/browser-chrome/src/toolUrl.ts. A tool's Space is its tab's context, never part of its address.
 */
export const TOOLS = [
  { kind: "terminal", name: "Terminal", icon: "terminal" },
  { kind: "agents", name: "Agent", icon: "sparkles" },
  { kind: "editor", name: "Editor", icon: "chevron.code" },
  { kind: "files", name: "Files", icon: "folder" },
  { kind: "git", name: "Git", icon: "branch" },
  { kind: "search", name: "Search", icon: "magnifyingglass" },
  { kind: "notes", name: "Notes", icon: "note" },
  { kind: "tasks", name: "Tasks", icon: "checklist" },
] as const;

export type ToolKind = (typeof TOOLS)[number]["kind"];

export const isToolURL = (url: string) => url.startsWith("melon:");

export const toolFor = (url: string) => TOOLS.find((t) => url.startsWith(`melon://${t.kind}/`));

/** A new tool tab's address. Each terminal tab is its own shell session. */
export const toolURL = (kind: ToolKind) =>
  kind === "terminal" ? `melon://terminal/?sid=${crypto.randomUUID()}` : `melon://${kind}/`;
