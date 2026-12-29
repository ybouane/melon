import type { IconName } from "./icons.js";
import { t } from "@melon/i18n";

/** Every permission Chrome can ask for, by both its request key (PermissionKeyForRequestType, e.g. "camera_stream") and
 * its settings key ("camera"), as macOS's PermissionMeta: the verb for the prompt, the noun for the settings rows and a
 * symbol. Symbols the shell has no drawing of yet fall back to the raised hand. */
const META: Record<string, { verb: string; noun: string; icon: IconName }> = {};
const add = (keys: string[], verb: string, noun: string, icon: IconName) => keys.forEach((k) => (META[k] = { verb, noun, icon }));
add(["camera", "camera_stream", "camera_pan_tilt_zoom", "camera-pan-tilt-zoom"], t("use your camera"), t("Camera"), "video");
add(["microphone", "mic_stream", "mic"], t("use your microphone"), t("Microphone"), "mic");
add(["location", "geolocation"], t("know your location"), t("Location"), "location");
add(["notifications"], "show notifications", t("Notifications"), "bell");
add(["clipboard"], t("read your clipboard"), t("Clipboard"), "doc.on.clipboard");
add(["midi_sysex", "midi"], "use your MIDI devices", "MIDI devices", "hand.raised");
add(["local_fonts"], t("see the fonts on your device"), t("Fonts"), "textformat.size");
add(["idle_detection"], t("know when you're idle"), t("Idle detection"), "clock");
add(["file_system"], t("edit files on your device"), t("File editing"), "folder");
add(["files-read"], t("view the files and folders you opened with it"), t("File access"), "folder");
add(["files-edit"], t("edit the files and folders you opened with it"), t("File editing"), "folder");
add(["hand_tracking"], t("track your hand movements"), t("Hand tracking"), "hand.raised");
add(["window_management"], t("manage windows on your displays"), t("Window management"), "macwindow");
add(["sensors"], t("use your device's motion sensors"), t("Motion sensors"), "hand.raised");
add(["pointer_lock"], t("hide your pointer"), t("Pointer lock"), "hand.raised");
add(["keyboard_lock"], t("capture keyboard shortcuts"), t("Keyboard lock"), "keyboard.fill");
add(["local_network_access", "local_network", "loopback_network"], t("access devices on your local network"), t("Local network"), "network");
add(["captured_surface_control"], t("control the screen you're sharing"), "Screen-share control", "macwindow.on.rectangle");
add(["multiple_downloads"], t("download multiple files"), t("Automatic downloads"), "arrow.down.circle");
add(["vr_session", "ar_session"], t("start an immersive session"), t("Immersive XR"), "hand.raised");
add(["protected_media_identifier"], t("play protected content"), t("Protected content"), "play.rectangle");
add(["storage_access", "top_level_storage_access"], t("use storage across sites"), "Cross-site storage", "externaldrive");
add(["register_protocol_handler"], t("handle certain links"), t("Protocol handlers"), "link");
add(["nfc_device"], "use NFC", "NFC", "hand.raised");
add(["disk_quota"], t("store data on your device"), t("Persistent storage"), "internaldrive");
add(["identity_provider", "web_app_installation", "web_printing", "smart_card"], t("use a device feature"), t("Site feature"), "hand.raised");

export function describe(kind: string) {
  return META[kind] ?? { verb: "use a feature", noun: t("Permission"), icon: "hand.raised" as const };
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
  /** Chrome can grant it for this visit only (camera, microphone, location…). */
  canAllowOnce?: boolean;
}
