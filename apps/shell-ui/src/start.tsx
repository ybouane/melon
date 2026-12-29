import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { installDialogAccess } from "./dialogAccess.js";
import { createHost } from "./host.js";

createRoot(document.getElementById("root")!).render(<App host={createHost()} />);
installDialogAccess();
