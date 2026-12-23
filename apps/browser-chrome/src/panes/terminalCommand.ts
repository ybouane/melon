/**
 * The text a terminal opened with a `command` puts at its prompt. A tool page's address can come from a link, so the
 * command is only typed: the person reads it and presses Return. Control characters go (a newline would run it, an
 * escape could drive the shell's line editor), and so do the characters that make text read differently than it is.
 */
export function typedCommand(command: string): string {
  return command
    .replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
}
