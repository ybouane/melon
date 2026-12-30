import "@melon/ui/tokens.css";
import "dockview/dist/styles/dockview.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { pageContext } from "./toolUrl.js";
import { reloadForLanguage, startLanguage } from "./startLanguage.js";
import { applyTheme, getTheme } from "./theme.js";

// The native shell gives the theme in the page's context (per-tool origins share no storage) and pushes changes through
// window.__melonSetTheme; the dev host takes it from the URL, else its own persisted value.
const shellTheme = pageContext()?.theme ?? new URLSearchParams(window.location.search).get("theme");
applyTheme(shellTheme === "light" || shellTheme === "dark" ? shellTheme : getTheme());
(window as unknown as { __melonSetTheme?: (t: "light" | "dark") => void }).__melonSetTheme = applyTheme;

// The language comes the same way (the dev host: ?lang=). The app is imported once it is set.
void startLanguage(pageContext()?.language ?? new URLSearchParams(window.location.search).get("lang")).then(() => import("./start.js"));
// The shell calls this when its language changes.
(window as unknown as { __melonSetLanguage?: (code: string) => void }).__melonSetLanguage = reloadForLanguage;
