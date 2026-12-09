// Which desktop this shell runs on, for the few words that name it (the UI itself is shared by Windows and Linux).
export const onLinux = typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent);
export const OS = onLinux ? "Linux" : "Windows";
/** "Explorer" on Windows; Linux file managers differ (Files, Dolphin…), so it is the generic name there. */
export const FILE_MANAGER = onLinux ? "File Manager" : "File Explorer";
