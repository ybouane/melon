import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClientProvider } from "@commander/client";
import "@commander/ui/tokens.css";
import "dockview/dist/styles/dockview.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./monaco-setup.js";
import { App } from "./App.js";
import { AppProvider } from "./store.js";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClientProvider>
      <AppProvider>
        <App />
      </AppProvider>
    </ClientProvider>
  </StrictMode>,
);
