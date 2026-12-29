import { t } from "@melon/i18n";
/**
 * Finding private things in recognised text: emails, API keys and tokens, card numbers, phone numbers, addresses of
 * machines, and values typed after "password:" and the like. Pure: lines of words with boxes in, boxes out.
 */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface OcrWord {
  text: string;
  box: Box;
}
export interface OcrLine {
  words: OcrWord[];
}

export type SensitiveKind = "email" | "key" | "token" | "card" | "phone" | "ip" | "secret";
export const KIND_LABEL: Record<SensitiveKind, string> = {
  email: t("Email address"),
  key: "API key",
  token: t("Token"),
  card: t("Card number"),
  phone: t("Phone number"),
  ip: "IP address",
  secret: t("Password or secret"),
};

export interface Finding {
  kind: SensitiveKind;
  text: string;
  box: Box;
}

/** Shannon entropy of a string, in bits per character. */
export function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let h = 0;
  for (const v of n.values()) h -= (v / s.length) * Math.log2(v / s.length);
  return h;
}

export function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

interface Rule {
  kind: SensitiveKind;
  re: RegExp;
  /** The part of the match to hide (default: all of it). */
  group?: number;
  ok?: (m: RegExpExecArray) => boolean;
}

const RULES: Rule[] = [
  { kind: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  {
    kind: "key",
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|[spr]k_(?:live|test)_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,})\b/g,
  },
  { kind: "key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: "token", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: "token", re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g, group: 1 },
  {
    kind: "secret",
    re: /\b(?:pass(?:word|wd)?|secret|token|api[_-]?key|auth(?:orization)?|private[_-]?key)\b["']?\s*[:=]\s*["']?([^\s"',;]{6,})/gi,
    group: 1,
  },
  {
    kind: "card",
    re: /\b(?:\d[ -]?){13,19}\b/g,
    ok: (m) => {
      const d = m[0].replace(/\D/g, "");
      return d.length >= 13 && d.length <= 19 && luhn(d) && !/^(\d)\1+$/.test(d);
    },
  },
  {
    kind: "ip",
    re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  },
  {
    kind: "phone",
    re: /(?<![\w.])\+?\d[\d ().-]{8,16}\d(?![\w.])/g,
    ok: (m) => {
      const d = m[0].replace(/\D/g, "");
      // 10–15 digits, written as a phone number (spaces, dashes, brackets or a leading +), not a plain number.
      return d.length >= 10 && d.length <= 15 && /[ ().+-]/.test(m[0]);
    },
  },
  {
    kind: "token",
    re: /\b[A-Za-z0-9_-]{28,}\b/g,
    ok: (m) => /[A-Za-z]/.test(m[0]) && /\d/.test(m[0]) && entropy(m[0]) >= 3.6,
  },
];

/** The text of a line and where each word sits in it. */
function layout(line: OcrLine): { text: string; spans: { s: number; e: number; w: OcrWord }[] } {
  let text = "";
  const spans: { s: number; e: number; w: OcrWord }[] = [];
  for (const w of line.words) {
    if (!w.text) continue;
    if (text) text += " ";
    spans.push({ s: text.length, e: text.length + w.text.length, w });
    text += w.text;
  }
  return { text, spans };
}

/** The box of characters [s, e) of a line: the words they touch, the first and last cut in proportion. */
function boxOf(spans: { s: number; e: number; w: OcrWord }[], s: number, e: number): Box | null {
  let box: Box | null = null;
  for (const sp of spans) {
    if (sp.e <= s || sp.s >= e) continue;
    const { x0, x1, y0, y1 } = sp.w.box;
    const len = Math.max(1, sp.e - sp.s);
    const a = x0 + ((x1 - x0) * Math.max(0, s - sp.s)) / len;
    const b = x0 + ((x1 - x0) * Math.min(len, e - sp.s)) / len;
    box = box ? { x0: Math.min(box.x0, a), x1: Math.max(box.x1, b), y0: Math.min(box.y0, y0), y1: Math.max(box.y1, y1) } : { x0: a, x1: b, y0, y1 };
  }
  return box;
}

const overlaps = (a: Box, b: Box): boolean => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** Everything private in `lines`, one finding per area (a stretch two rules both match is reported once). */
export function findSensitive(lines: OcrLine[]): Finding[] {
  const out: Finding[] = [];
  for (const line of lines) {
    const { text, spans } = layout(line);
    if (text.length < 5) continue;
    const here: Finding[] = [];
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(text))) {
        if (m[0].length === 0) rule.re.lastIndex++;
        if (rule.ok && !rule.ok(m)) continue;
        const grp = rule.group ? m[rule.group] : m[0];
        if (!grp) continue;
        const s = rule.group ? m.index + m[0].lastIndexOf(grp) : m.index;
        const box = boxOf(spans, s, s + grp.length);
        if (!box) continue;
        if (here.some((f) => overlaps(f.box, box))) continue;
        here.push({ kind: rule.kind, text: grp, box });
      }
    }
    out.push(...here);
  }
  return out;
}
