/** What a permission asks, in the words Chrome and the macOS card use. */
const WORDS: Record<string, { ask: string; icon: "location" | "bell" | "video" | "mic" | "doc.on.clipboard" | "folder" | "hand.raised" }> = {
  geolocation: { ask: "Know your location", icon: "location" },
  notifications: { ask: "Show notifications", icon: "bell" },
  "camera-pan-tilt-zoom": { ask: "Control your camera", icon: "video" },
  camera: { ask: "Use your camera", icon: "video" },
  microphone: { ask: "Use your microphone", icon: "mic" },
  mic: { ask: "Use your microphone", icon: "mic" },
  clipboard: { ask: "See text and images copied to the clipboard", icon: "doc.on.clipboard" },
  "files-read": { ask: "View files it was given access to", icon: "folder" },
  "files-edit": { ask: "Edit files it was given access to", icon: "folder" },
};

export function describe(kind: string) {
  return WORDS[kind] ?? { ask: kind.replace(/[-_]/g, " "), icon: "hand.raised" as const };
}

export interface PendingPermission {
  id: string;
  page: string;
  origin: string;
  kinds: string[];
}
