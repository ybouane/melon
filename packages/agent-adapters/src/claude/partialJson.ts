/**
 * Best-effort reads of a tool input that is still streaming (`input_json_delta`, docs/AGENT-SESSIONS.md §10.4), so a
 * row can say "Writing src/app.ts…" or show the command before the call is complete. Never throws: a prefix that can't
 * be made into JSON yields what the field scan finds, or nothing.
 */

/** Close an unfinished JSON prefix (open string, dangling key or comma, open arrays and objects) and parse it. */
export function parsePartialJson(src: string): unknown {
  const s = src.trim();
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    /* finish it below */
  }
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") stack.push("}");
    else if (c === "[") stack.push("]");
    else if (c === "}" || c === "]") stack.pop();
  }
  let out = s;
  if (inStr) {
    // A half-written escape (`\` or `\u12`) can't be closed: drop it.
    out = out.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/(?<!\\)\\$/, "");
    out += '"';
  }
  // A key with no value yet (`{"a": 1, "b"` / `{"a": 1, "b":`) or a trailing comma.
  for (;;) {
    const before = out;
    out = out.replace(/,\s*$/, "").replace(/[{,]\s*"(?:[^"\\]|\\.)*"\s*:?\s*$/, (m) => (m.startsWith("{") ? "{" : ""));
    out = out.replace(/:\s*$/, ": null");
    // A bare literal cut short (`tru`, `nul`, `-`, `1.`).
    out = out.replace(/:\s*(t|tr|tru|f|fa|fal|fals|n|nu|nul|-|\d+\.)$/, ": null");
    if (out === before) break;
  }
  const closed = out + stack.reverse().join("");
  try {
    return JSON.parse(closed);
  } catch {
    return undefined;
  }
}

/** The fields a tool row shows early, by name. */
const FIELDS = ["file_path", "path", "notebook_path", "command", "pattern", "query", "url", "description", "subagent_type", "prompt"] as const;
export type PartialField = (typeof FIELDS)[number];

/**
 * The string fields of a streaming tool input. `complete` lists the fields whose string is already closed (a path that
 * is still being typed shouldn't be shown as the final one).
 */
export function partialFields(src: string): { fields: Partial<Record<PartialField, string>>; complete: Set<PartialField> } {
  const fields: Partial<Record<PartialField, string>> = {};
  const complete = new Set<PartialField>();
  const parsed = parsePartialJson(src);
  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  for (const k of FIELDS) {
    const re = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(")?`);
    const m = re.exec(src);
    const v = obj?.[k];
    if (typeof v === "string") fields[k] = v;
    else if (m) fields[k] = unescape(m[1]!);
    if (m?.[2]) complete.add(k);
  }
  return { fields, complete };
}

function unescape(s: string): string {
  try {
    return JSON.parse(`"${s.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/(?<!\\)\\$/, "")}"`) as string;
  } catch {
    return s;
  }
}
