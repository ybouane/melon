import type { Space } from "./spaces.js";
import { t } from "@melon/i18n";

/**
 * What this window is, from its address (the native side opens `chrome://melon-shell/?window=…&open=…`), as macOS's
 * MainWindowController.Role: the first window keeps the session; another opens the same Spaces with a new tab; a
 * private window is off the record, with no Spaces of its own and nothing kept.
 */
export type WindowRole = "primary" | "secondary" | "private";

const query = new URLSearchParams(location.search);
const role = query.get("window");
export const WINDOW_ROLE: WindowRole = role === "private" || role === "secondary" ? role : "primary";
export const IS_PRIVATE = WINDOW_ROLE === "private";
/** The address the window was opened on (New Window from a link), if any. */
export const OPEN_URL = query.get("open") ?? "";

/** The private window's only Space (macOS ChromeLook: #4B3F72, flat dark). Its pages are all off the record. */
export const PRIVATE_SPACE: Space = {
  id: "private",
  name: t("Private window"),
  icon: "eyeglasses",
  accent: "4B3F72",
  background: "flat dark noise=0.50",
  profileId: "private",
};

export const PRIVATE_FOOTNOTE = t("History, cookies and site data are deleted when you close all private windows.");
