import type { IconName } from "./icons.js";

/** Every permission Chrome can ask for, by both its request key (PermissionKeyForRequestType, e.g. "camera_stream") and
 * its settings key ("camera"), as macOS's PermissionMeta: the verb for the prompt, the noun for the settings rows and a
 * symbol. Symbols the shell has no drawing of yet fall back to the raised hand. */
const META: Record<string, { verb: string; noun: string; icon: IconName }> = {};
const add = (keys: string[], verb: string, noun: string, icon: IconName) => keys.forEach((k) => (META[k] = { verb, noun, icon }));
add(["camera", "camera_stream", "camera_pan_tilt_zoom", "camera-pan-tilt-zoom"], "use your camera", "Camera", "video");
add(["microphone", "mic_stream", "mic"], "use your microphone", "Microphone", "mic");
add(["location", "geolocation"], "know your location", "Location", "location");
add(["notifications"], "show notifications", "Notifications", "bell");
add(["clipboard"], "read your clipboard", "Clipboard", "doc.on.clipboard");
add(["midi_sysex", "midi"], "use your MIDI devices", "MIDI devices", "hand.raised");
add(["local_fonts"], "see the fonts on your device", "Fonts", "textformat.size");
add(["idle_detection"], "know when you're idle", "Idle detection", "clock");
add(["file_system"], "edit files on your device", "File editing", "folder");
add(["files-read"], "view the files and folders you opened with it", "File access", "folder");
add(["files-edit"], "edit the files and folders you opened with it", "File editing", "folder");
add(["hand_tracking"], "track your hand movements", "Hand tracking", "hand.raised");
add(["window_management"], "manage windows on your displays", "Window management", "macwindow");
add(["sensors"], "use your device's motion sensors", "Motion sensors", "hand.raised");
add(["pointer_lock"], "hide your pointer", "Pointer lock", "hand.raised");
add(["keyboard_lock"], "capture keyboard shortcuts", "Keyboard lock", "keyboard.fill");
add(["local_network_access", "local_network", "loopback_network"], "access devices on your local network", "Local network", "network");
add(["captured_surface_control"], "control the screen you're sharing", "Screen-share control", "macwindow.on.rectangle");
add(["multiple_downloads"], "download multiple files", "Automatic downloads", "arrow.down.circle");
add(["vr_session", "ar_session"], "start an immersive session", "Immersive XR", "hand.raised");
add(["protected_media_identifier"], "play protected content", "Protected content", "play.rectangle");
add(["storage_access", "top_level_storage_access"], "use storage across sites", "Cross-site storage", "externaldrive");
add(["register_protocol_handler"], "handle certain links", "Protocol handlers", "link");
add(["nfc_device"], "use NFC", "NFC", "hand.raised");
add(["disk_quota"], "store data on your device", "Persistent storage", "internaldrive");
add(["identity_provider", "web_app_installation", "web_printing", "smart_card"], "use a device feature", "Site feature", "hand.raised");

export function describe(kind: string) {
  return META[kind] ?? { verb: "use a feature", noun: "Permission", icon: "hand.raised" as const };
}

/** "use your camera" · "use your camera and microphone" · "use your camera, microphone and …" (PermissionRequestBanner). */
export function phrase(kinds: readonly string[]): string {
  const verbs = [...new Set(kinds.map((k) => describe(k).verb))];
  if (verbs.length === 0) return "use a feature";
  if (verbs.length === 1) return verbs[0]!;
  return `${verbs.slice(0, -1).join(", ")} and ${verbs[verbs.length - 1]}`;
}

export interface PendingPermission {
  id: string;
  page: string;
  origin: string;
  kinds: string[];
}
