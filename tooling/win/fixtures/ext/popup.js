const out = document.getElementById("t");
const log = (s) => (out.textContent += "\n" + s);
out.textContent = "";
chrome.tabs.query({ active: true }).then((t) => log("active any window: " + t.length + " " + (t[0] ? t[0].url : "")));
chrome.tabs.query({ active: true, currentWindow: true }).then((t) => log("current window: " + t.length));
chrome.windows.getCurrent().then((w) => log("window " + (w && w.id) + " focused " + (w && w.focused))).catch((e) => log("getCurrent " + e));
chrome.windows.getAll().then((w) => log("windows " + w.length));
