/**
 * Strip credentials from text that is about to be shown or stored (provider errors, CLI stderr). Provider tools echo
 * request headers, env and URLs in failures; T3 Code redacts the same classes before surfacing them.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, "$1-…"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer …"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "…jwt…"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "…token…"],
  // key=value / "key": "value" for credential-looking keys (including compound ones like ANTHROPIC_API_KEY).
  [/((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|token|secret|password|passwd|authorization)(?:[_-][A-Za-z0-9]+)*["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi, "$1…"],
  // credentials in URLs: https://user:pass@host and ?token=… query values.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, "$1…@"],
];

export function redactSecrets(text: string, known: Iterable<string> = []): string {
  let out = text;
  for (const v of known) if (v.length >= 8) out = out.split(v).join("…");
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}
