import { languageChoice } from "./languageChoice.js";
import { startLanguage } from "./startLanguage.js";
import "./tokens.css";
import "./styles.css";
import "./chrome.css";
import "./floating.css";
import "./forced-colors.css";
import "./rtl.css";

// Events from the shell wait for the app to ask for them, so loading it a moment later loses nothing.
void startLanguage(languageChoice()).then(() => import("./start.js"));
