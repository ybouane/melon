import { languageChoice } from "./languageChoice.js";
import { startLanguage } from "./startLanguage.js";
import "./tokens.css";
import "./styles.css";
import "./chrome.css";
import "./floating.css";
import "./forced-colors.css";
import "./rtl.css";

// Events from the shell wait for the app to ask for them, so loading it a moment later loses nothing.
// The shell says which language it speaks (`?lang=`); outside it, this window's own choice.
void startLanguage(new URLSearchParams(window.location.search).get("lang") ?? languageChoice()).then(() => import("./start.js"));
