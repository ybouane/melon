import { t as tr } from "@melon/i18n";
/** Markdown in and out of notes: a note's title is not part of its document, so files carry it as a leading `# `. */

/** Split an imported file: a leading `# heading` becomes the title, the rest the note. */
export function splitTitle(markdown: string, fallbackTitle: string): { title: string; body: string } {
  const text = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // YAML front matter stays in the body (Milkdown shows it as text); only a first-line H1 is taken.
  const m = /^\s*#[ \t]+([^\n]+?)[ \t#]*(?:\n+|$)/.exec(text);
  if (m) return { title: m[1]!.trim(), body: text.slice(m[0].length) };
  return { title: fallbackTitle, body: text };
}

/** A note as a Markdown file: `# Title` then the document. */
export function withTitle(title: string, body: string): string {
  const t = title.trim();
  const b = body.replace(/^\n+/, "");
  return t ? `# ${t}\n\n${b}` : b;
}

/** A file name for an exported note. */
export function fileNameFor(title: string): string {
  const base =
    title
      .replace(/[/\\:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+/, "")
      .trim()
      .slice(0, 80) || tr("Untitled");
  return `${base}.md`;
}

/** A file's name without its Markdown extension. */
export function baseName(name: string): string {
  return (name.split("/").pop() ?? name).replace(/\.(md|markdown|mdown|txt)$/i, "") || tr("Untitled");
}
