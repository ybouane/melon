/**
 * Recognising why an agent turn failed, so the UI can say what happened in plain words and offer the fix (sign in,
 * install, update, wait for the limit to reset) instead of a raw CLI line or an endless "Thinking".
 *
 * Classification works on the provider's own words (Claude Code result text and stderr, Codex errors, ssh exits) plus,
 * when there is one, the Agent SDK's structured error code (`SDKAssistantMessageError`) and HTTP status.
 */
import type { AgentFailure, AgentFailureKind } from "@melon/types";

/** The Agent SDK's assistant-message error codes. */
export type SdkErrorCode =
  | "authentication_failed"
  | "oauth_org_not_allowed"
  | "billing_error"
  | "rate_limit"
  | "overloaded"
  | "invalid_request"
  | "model_not_found"
  | "server_error"
  | "unknown"
  | "max_output_tokens";

const ACTION: Partial<Record<AgentFailureKind, AgentFailure["action"]>> = {
  not_installed: "install",
  signed_out: "signin",
  auth_expired: "signin",
  outdated: "update",
  rate_limited: "retry",
  overloaded: "retry",
  network: "retry",
  start_timeout: "retry",
  disconnected: "reconnect",
};

// Most specific first: an expired sign-in mentions 401, a usage limit can mention "rate".
const RULES: Array<[AgentFailureKind, RegExp]> = [
  ["start_timeout", /didn't start .* within \d+s/i],
  [
    "disconnected",
    /lost the ssh connection|connection to the server (was )?lost|remote machine (is )?(offline|unreachable)|is disconnected\b/i,
  ],
  [
    "not_installed",
    /\bENOENT\b|command not found|: not found\b|isn't on the login PATH|executable not found|is not installed|not installed on|no such file or directory.*\b(claude|codex)\b/i,
  ],
  [
    "outdated",
    /unknown option|unknown argument|unexpected argument|unrecognized (option|argument)|unknown variant|method not found|-32601|requires (a newer|claude code|codex) |please (update|upgrade)|is (too old|outdated|no longer supported)|update (claude|codex) to/i,
  ],
  [
    "usage_limit",
    /usage limit|hit your (usage )?limit|limit reached|out of (extra )?usage|weekly limit|5-hour limit|usage_limit_reached|quota exceeded|insufficient_quota|exceeded your current quota/i,
  ],
  ["billing", /credit balance is too low|billing|payment required|\b402\b/i],
  [
    "signed_out",
    /not logged in|please run \/login|not signed in|no credentials|missing (api key|credentials)|run `?(claude|codex) login`?|codex login\b/i,
  ],
  [
    "auth_expired",
    /invalid api key|oauth (access )?token (has )?(expired|is invalid|revoked)|token (has )?expired|failed to authenticate|authentication[_ ](error|failed)|could not be refreshed|refresh[_ ]token|log in again|sign in again|\b401\b|unauthori[sz]ed|oauth_org_not_allowed|not allowed to use/i,
  ],
  [
    "model_unavailable",
    /model_not_found|not_found_error.*model|model .* (does not exist|not found|isn't available)|issue with the selected model|do not have access to (the )?model/i,
  ],
  ["rate_limited", /rate[_ ]limit|too many requests|\b429\b/i],
  [
    "overloaded",
    /overloaded|\b529\b|\b50[023]\b|internal server error|api_error|server_error|service unavailable|bad gateway/i,
  ],
  [
    "network",
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|getaddrinfo|fetch failed|socket hang up|connection error|unable to connect|network (error|is unreachable)/i,
  ],
];

const FROM_SDK: Partial<Record<SdkErrorCode, AgentFailureKind>> = {
  authentication_failed: "auth_expired",
  oauth_org_not_allowed: "auth_expired",
  billing_error: "billing",
  rate_limit: "rate_limited",
  overloaded: "overloaded",
  model_not_found: "model_unavailable",
  server_error: "overloaded",
};

/** Epoch ms of a reset the text states: Claude Code's old `…limit reached|<epoch seconds>` form. */
function resetFrom(text: string): number | undefined {
  const m = /limit reached\|(\d{9,13})/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n < 1e12 ? n * 1000 : n;
}

/**
 * The failure `text` describes, or null when it isn't a known one. `code` (the SDK's error code) and `status` (HTTP)
 * refine it: a text match is preferred, since the words are more specific than "authentication_failed".
 */
export function classifyFailure(
  text: string,
  opts: { code?: string; status?: number | null; resetsAt?: number } = {},
): AgentFailure | null {
  const t = text ?? "";
  let kind: AgentFailureKind | undefined = RULES.find(([, re]) => re.test(t))?.[0];
  if (!kind && opts.code) kind = FROM_SDK[opts.code as SdkErrorCode];
  if (!kind && opts.status === 401) kind = "auth_expired";
  if (!kind && opts.status === 429) kind = "rate_limited";
  if (!kind && opts.status && opts.status >= 500) kind = "overloaded";
  // The SDK knows a rejected sign-in for sure; a text that only said "401" stays auth_expired, "not logged in" wins.
  if (kind === "rate_limited" && /limit/i.test(t) && opts.resetsAt) kind = "usage_limit";
  if (!kind) return null;
  const resetsAt = opts.resetsAt ?? resetFrom(t);
  const detail = t
    .replace(/\|\d{9,13}/, "")
    .trim()
    .slice(0, 400);
  return {
    kind,
    ...(ACTION[kind] ? { action: ACTION[kind] } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(detail ? { detail } : {}),
  };
}

function when(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (ms - now < 20 * 3600_000 && d.getDate() === new Date(now).getDate()) return `at ${time}`;
  return `on ${d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })} at ${time}`;
}

/**
 * What to tell the user. `provider` is the product name ("Claude Code", "Codex"), `where` the machine ("on this Mac",
 * "on build-box"). The provider's own words go in `failure.detail`, not here.
 */
export function describeFailure(f: AgentFailure, provider: string, where: string): string {
  switch (f.kind) {
    case "not_installed":
      return `${provider} isn't installed ${where}. Install it, sign in, then send your message again.`;
    case "signed_out":
      return `${provider} isn't signed in ${where}. Sign in, then send your message again.`;
    case "auth_expired":
      return `${provider}'s sign-in ${where} has expired or was refused. Sign in again, then send your message again.`;
    case "outdated":
      return `${provider} ${where} is too old for Melon. Update it, then send your message again.`;
    case "usage_limit":
      return `You've reached your ${provider === "Codex" ? "ChatGPT" : "Claude"} usage limit${f.resetsAt ? `. It resets ${when(f.resetsAt)}` : ""}. Send your message again once it resets, or switch to another model or provider.`;
    case "billing":
      return `${provider}'s account has no credit left. Add credit or sign in with a subscription, then try again.`;
    case "rate_limited":
      return `${provider} is being rate limited right now. Wait a moment, then send your message again.`;
    case "overloaded":
      return `${provider}'s servers are overloaded or having trouble. Wait a moment, then send your message again.`;
    case "network":
      return `${provider} couldn't reach its servers ${where}. Check the internet connection there, then try again.`;
    case "model_unavailable":
      return `This model isn't available to your ${provider} account. Pick another model and try again.`;
    case "start_timeout":
      return `${provider} didn't start ${where}. It may be waiting at a prompt, or the install may be broken: run it once in a terminal there, then try again.`;
    case "disconnected":
      return `The connection to the machine this Space runs on was lost. Reconnect it from the sidebar; the session picks up again when it's back.`;
  }
}

/** A system message for a failed turn: the plain sentence plus the structured failure, or the raw text when unknown. */
export function failureMessage(
  text: string,
  provider: string,
  where: string,
  opts: Parameters<typeof classifyFailure>[1] = {},
): { t: "message"; role: "system"; text: string; failure?: AgentFailure } {
  const failure = classifyFailure(text, opts);
  if (!failure) return { t: "message", role: "system", text };
  return { t: "message", role: "system", text: describeFailure(failure, provider, where), failure };
}
