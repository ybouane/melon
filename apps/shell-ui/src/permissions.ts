/** What a permission asks, in the words Chrome and the macOS card use. */
const WORDS: Record<string, { ask: string; icon: "pin" | "bell" | "camera" | "mic" | "clipboard" | "lock" }> = {
  geolocation: { ask: "Know your location", icon: "pin" },
  notifications: { ask: "Show notifications", icon: "bell" },
  "camera-pan-tilt-zoom": { ask: "Control your camera", icon: "camera" },
  camera: { ask: "Use your camera", icon: "camera" },
  microphone: { ask: "Use your microphone", icon: "mic" },
  mic: { ask: "Use your microphone", icon: "mic" },
  clipboard: { ask: "See text and images copied to the clipboard", icon: "clipboard" },
  "files-read": { ask: "View files it was given access to", icon: "lock" },
  "files-edit": { ask: "Edit files it was given access to", icon: "lock" },
};

export function describe(kind: string) {
  return WORDS[kind] ?? { ask: kind.replace(/[-_]/g, " "), icon: "lock" as const };
}

export interface PendingPermission {
  id: string;
  page: string;
  origin: string;
  kinds: string[];
}
