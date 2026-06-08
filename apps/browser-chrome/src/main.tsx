import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClientProvider } from "@melon/client";
import "@melon/ui/tokens.css";
import "dockview/dist/styles/dockview.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./monaco-setup.js";
import { App } from "./App.js";
import { AppProvider } from "./store.js";
import { applyTheme, getTheme } from "./theme.js";

applyTheme(getTheme()); // restore persisted light/dark theme (§4)

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClientProvider>
      <AppProvider>
        <App />
      </AppProvider>
    </ClientProvider>
  </StrictMode>,
);
