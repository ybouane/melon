import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClientProvider } from "@melon/client";
import { App } from "./App.js";
import { SinglePane } from "./SinglePane.js";
import { AppProvider } from "./store.js";
import { isSinglePane } from "./toolUrl.js";
import { installImageMenu } from "./imageMenu.js";

installImageMenu();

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
