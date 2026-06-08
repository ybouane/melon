/** Theming (PLAN.md §4) — CSS-variable themes (Obsidian-/VS Code-compatible), persisted. */
export type Theme = "dark" | "light";
const KEY = "melon.theme";

export function getTheme(): Theme {
  return (localStorage.getItem(KEY) as Theme | null) ?? "dark";
}
export function applyTheme(t: Theme): void {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(KEY, t);
}
export function toggleTheme(): Theme {
  const next: Theme = getTheme() === "dark" ? "light" : "dark";
  applyTheme(next);
  return next;
}
