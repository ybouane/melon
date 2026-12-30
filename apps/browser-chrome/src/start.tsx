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
const app = createRoot(document.getElementById("root")!);
// Built anew each time, so that drawing again in another language reaches every component.
const render = () =>
  app.render(
    <StrictMode>
      <ClientProvider>
        <AppProvider>{isSinglePane() ? <SinglePane /> : <App />}</AppProvider>
      </ClientProvider>
    </StrictMode>,
  );
render();
window.addEventListener("melon:language", render);
