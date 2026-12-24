/** Option/Alt + arrow, sent the way shells expect it. xterm 6 dropped this mapping, and zsh and bash only move by word on
 * these sequences, not on xterm's `CSI 1;3D`. Returns null for every other key, which xterm then handles itself. */
export function altArrowSequence(
  e: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
  apple: boolean,
): string | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  switch (e.key) {
    case "ArrowLeft":
      return apple ? "\x1bb" : "\x1b[1;5D";
    case "ArrowRight":
      return apple ? "\x1bf" : "\x1b[1;5C";
    // On a Mac, Option+Up/Down keep xterm's own sequences.
    case "ArrowUp":
      return apple ? null : "\x1b[1;5A";
    case "ArrowDown":
      return apple ? null : "\x1b[1;5B";
    default:
      return null;
  }
}
