/**
 * Takes passwords, cookies and tokens out of what a page logged or requested, before an agent reads it or it is saved
 * (docs/BROWSER-MCP.md "Problems on a page"). Works on text alone, so it can only know secrets by their shape or by the
 * name beside them: request and response contents are never collected in the first place.
 */
export const REMOVED = "[removed]";

/** Names whose value is a secret, in an address, a header, JSON or `name=value` text. */
const NAME =
  "(?:[\\w.-]*(?:passw(?:or)?d|passphrase|passcode|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|session[_-]?id|sessid|csrf|xsrf|signature|authorization|cookie|jwt|otp)[\\w.-]*|auth|sid|sig|code|state|nonce|pin|key|ticket|assertion)";
const SECRET_NAME = new RegExp(`^${NAME}$`, "i");
/** In free text, words such as "code" and "state" are ordinary: only names that say secret. */
const TEXT_NAME =
  "[\\w.-]*(?:passw(?:or)?d|passphrase|passcode|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|session[_-]?id|sessid|csrf|xsrf|jwt|otp)[\\w.-]*";

const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REMOVED],
  // Whole header lines.
  [
    /\b((?:set-)?cookie|(?:proxy-)?authorization|x-[\w-]*(?:token|key|auth)[\w-]*)(["']?\s*[:=]\s*)[^\n]+/gi,
    `$1$2${REMOVED}`,
  ],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REMOVED}`],
  // name: value, name=value, "name":"value"
  [
    new RegExp(
      `(["']?\\b${TEXT_NAME}["']?\\s*[:=]\\s*)("(?:[^"\\\\\\n]|\\\\.)*"?|'(?:[^'\\\\\\n]|\\\\.)*'?|[^\\s,;&}\\]]+)`,
      "gi",
    ),
    `$1${REMOVED}`,
  ],
  // A JSON Web Token, then the well-known keys.
  [/\beyJ[\w-]{6,}\.[\w-]{4,}(?:\.[\w-]*)?/g, REMOVED],
  [/\b(?:sk|pk|rk)[-_](?:live|test|proj|ant|or)?[-_]?[\w-]{16,}/g, REMOVED],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeoprs]-|npm_|whsec_|shpat_|hf_|dop_v1_)[\w-]{10,}/g, REMOVED],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REMOVED],
  [/\bAIza[\w-]{30,}/g, REMOVED],
];

/** A long run of letters in both cases and digits: a key or a token, whatever it's called. */
const LONG = /[\w+/=-]{32,}/g;
const looksRandom = (s: string): boolean =>
  /[a-z]/.test(s) && /[A-Z]/.test(s) && (s.match(/\d/g)?.length ?? 0) >= 3 && !s.includes("//");

const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
function isCard(s: string): boolean {
  const d = s.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n > 4 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return /[1-9]/.test(d) && sum % 10 === 0;
}

const URLS = /\b(?:https?|wss?|ftp):\/\/[^\s"'<>`]+/gi;

/** An address with its sign-in, secret parameters and one-time path parts taken out. */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return redactWords(raw);
  }
  if (u.protocol === "data:") return "data:…";
  const pairs = (q: string): string =>
    q
      .split("&")
      .map((p) => {
        const i = p.indexOf("=");
        if (i < 0) return redactWords(p);
        let name = p.slice(0, i);
        let value = p.slice(i + 1);
        try {
          name = decodeURIComponent(name);
          value = decodeURIComponent(value.replace(/\+/g, " "));
        } catch {
          /* kept as written */
        }
        // An address inside an address (a return URL) can carry a token too.
        const nested = /^https?:\/\//i.test(value) ? redactUrl(value) : redactWords(value);
        return SECRET_NAME.test(name) || nested !== value ? `${p.slice(0, i)}=${REMOVED}` : p;
      })
      .join("&");
  const path = u.pathname
    .split("/")
    .map((part, i, all) =>
      /^(?:reset|reset-password|verify|confirm|invite|invitation|magic|magic-link|token|unsubscribe|activate)$/i.test(
        all[i - 1] ?? "",
      ) && part.length >= 8
        ? REMOVED
        : redactWords(part),
    )
    .join("/");
  const hash = u.hash.slice(1);
  return `${u.protocol}//${u.host}${path}${u.search ? `?${pairs(u.search.slice(1))}` : ""}${hash ? `#${hash.includes("=") ? pairs(hash) : redactWords(hash)}` : ""}`;
}

function redactWords(text: string): string {
  let t = text;
  for (const [re, to] of RULES) t = t.replace(re, to);
  return t.replace(LONG, (s) => (looksRandom(s) ? REMOVED : s)).replace(CARD, (s) => (isCard(s) ? REMOVED : s));
}

/** Text a page wrote, with the addresses in it cleaned as addresses. */
export function redactText(text: string): string {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(URLS)) {
    out += `${text.slice(at, m.index)}\u0000${redactUrl(m[0])}\u0000`;
    at = m.index + m[0].length;
  }
  // The addresses are done: the rest is cleaned around them, so a rule for text doesn't cut one in half.
  return (out + text.slice(at))
    .split("\u0000")
    .map((part, i) => (i % 2 ? part : redactWords(part)))
    .join("");
}
