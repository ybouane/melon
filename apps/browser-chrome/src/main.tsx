import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClientProvider } from "@melon/client";
import "@melon/ui/tokens.css";
import "dockview/dist/styles/dockview.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { App } from "./App.js";
import { SinglePane } from "./SinglePane.js";
import { AppProvider } from "./store.js";
import { isSinglePane, pageContext } from "./toolUrl.js";
import { applyTheme, getTheme } from "./theme.js";
import { installImageMenu } from "./imageMenu.js";

installImageMenu();

// The native shell gives the theme in the page's context (per-tool origins share no storage) and pushes changes through
// window.__melonSetTheme; the dev host takes it from the URL, else its own persisted value.
const shellTheme = pageContext()?.theme ?? new URLSearchParams(window.location.search).get("theme");
applyTheme(shellTheme === "light" || shellTheme === "dark" ? shellTheme : getTheme());
(window as unknown as { __melonSetTheme?: (t: "light" | "dark") => void }).__melonSetTheme = applyTheme;

// A `?tool=…` document is a native tool tab → render JUST that pane (the Swift shell draws the chrome);
// otherwise render the full dev-host composition (sidebar + content + rail).
const root = isSinglePane() ? <SinglePane /> : <App />;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClientProvider>
      <AppProvider>{root}</AppProvider>
    </ClientProvider>
  </StrictMode>,
);
