/**
 * The content blocker's rules beyond whole domains: EasyList and EasyPrivacy (Adblock Plus syntax) turned into rules of
 * Chromium's declarativeNetRequest engine, plus Melon's own two: ids that identify a person are taken off links to other
 * sites, and pages are told not to sell or share (Global Privacy Control). The engine only loads the file.
 *
 * What a downloaded list can do is block a request or let one through. Everything that changes a request is written here.
 */

export interface DnrRule {
  id: number;
  priority: number;
  action: {
    type: "block" | "allow" | "allowAllRequests" | "redirect" | "modifyHeaders";
    redirect?: { transform: { queryTransform: { removeParams: string[] } } };
    requestHeaders?: { header: string; operation: "set"; value: string }[];
  };
  condition: {
    urlFilter?: string;
    isUrlFilterCaseSensitive?: boolean;
    requestDomains?: string[];
    initiatorDomains?: string[];
    excludedInitiatorDomains?: string[];
    resourceTypes?: string[];
    excludedResourceTypes?: string[];
    requestMethods?: string[];
    domainType?: "firstParty" | "thirdParty";
  };
}

/** Ids 1 and 2 are the engine's own: the domain list, and the sites where nothing is blocked (priority `SITE_OFF`). */
export const FIRST_RULE_ID = 10;
const PRIORITY = { block: 1, allow: 3, important: 4 };
/** The engine's "nothing is blocked on this site" rule: over every list, under Global Privacy Control. */
export const SITE_OFF = 100;
/** Chromium takes 30,000 dynamic rules in all. */
export const MAX_RULES = 29_000;

/**
 * Parameters that say who clicked, dropped when a link leads to another site. Fewer than Copy Link drops
 * (LinkCleaner.swift): opening a link must never break it, so ids that pages need (unsubscribe, cashback, a site's own
 * share links) and campaign names that say nothing about the person (utm_*) stay.
 */
export const CLICK_IDS = [
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "yclid",
  "twclid",
  "ttclid",
  "li_fat_id",
  "igshid",
  "igsh",
  "mc_eid",
  "_hsenc",
  "__hssc",
  "__hstc",
  "__hsfp",
  "vero_id",
  "vero_conv",
  "ml_subscriber",
  "ml_subscriber_hash",
  "oly_anon_id",
  "oly_enc_id",
  "rb_clickid",
  "wickedid",
  "srsltid",
];

const EVERY_TYPE = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
];
const TYPES: Record<string, string> = {
  script: "script",
  image: "image",
  stylesheet: "stylesheet",
  css: "stylesheet",
  object: "object",
  font: "font",
  xmlhttprequest: "xmlhttprequest",
  xhr: "xmlhttprequest",
  subdocument: "sub_frame",
  frame: "sub_frame",
  ping: "ping",
  beacon: "ping",
  media: "media",
  websocket: "websocket",
  other: "other",
};
const HOST = /^(?=.{1,253}$)([a-z0-9_-]+\.)+[a-z0-9-]+$/;

type Parsed = Pick<DnrRule, "priority" | "action" | "condition">;

/** One line of a list as a rule, or null when it hides elements, needs something the engine can't do, or isn't a rule. */
export function parseFilter(raw: string): Parsed | null {
  let line = raw.trim();
  if (!line || line.startsWith("!") || line.startsWith("[") || /#[@?$%]*#/.test(line)) return null;
  const allow = line.startsWith("@@");
  if (allow) line = line.slice(2);

  let options: string[] = [];
  const dollar = line.lastIndexOf("$");
  if (dollar >= 0 && /^[a-z0-9~_-]+(=|,|$)/i.test(line.slice(dollar + 1))) {
    options = line.slice(dollar + 1).split(",");
    line = line.slice(0, dollar);
  }
  // Regular expressions are few and cost the most to run.
  if (/^\/.*\/$/.test(line) && line.length > 1) return null;

  const condition: DnrRule["condition"] = {};
  const only: string[] = [];
  const not: string[] = [];
  let important = false;
  let wholePage = false;
  let popup = false;
  for (const option of options) {
    const off = option.startsWith("~");
    const [name = "", value = ""] = (off ? option.slice(1) : option).split(/=(.*)/s);
    const type = TYPES[name.toLowerCase()];
    if (type) (off ? not : only).push(type);
    else if (name === "third-party" || name === "3p") condition.domainType = off ? "firstParty" : "thirdParty";
    else if (name === "first-party" || name === "1p") condition.domainType = off ? "thirdParty" : "firstParty";
    else if (name === "match-case") condition.isUrlFilterCaseSensitive = true;
    else if (name === "important") important = true;
    else if (name === "document" || name === "doc") wholePage ||= !off;
    else if (name === "popup") popup = true;
    else if (name === "domain" && value && !off) {
      const sites = value.toLowerCase().split("|");
      const on = sites.filter((s) => !s.startsWith("~"));
      const except = sites.filter((s) => s.startsWith("~")).map((s) => s.slice(1));
      // "google.*" can't be said: as an exception to a rule that would block too much; as a place, that one is left out.
      if (except.some((s) => !HOST.test(s))) return null;
      const known = on.filter((s) => HOST.test(s));
      if (on.length && !known.length) return null;
      if (known.length) condition.initiatorDomains = known;
      if (except.length) condition.excludedInitiatorDomains = except;
    } else return null;
  }
  if (only.length) condition.resourceTypes = [...new Set(only)].sort();
  else if (not.length) condition.excludedResourceTypes = [...new Set(["main_frame", ...not])].sort();
  // Pop-ups and whole pages are navigations: a list doesn't get to stop those.
  if ((popup || wholePage) && !only.length && !allow) return null;
  if (popup && !only.length && !wholePage) return null;

  const host = /^\|\|([^/^*|:?]+)\^?\|?$/.exec(line)?.[1]?.toLowerCase();
  if (host && HOST.test(host) && (line.endsWith("^") || !/\.[a-z]{0,1}$/.test(host))) {
    condition.requestDomains = [host];
    delete condition.isUrlFilterCaseSensitive;
  } else {
    const filter = line.replace(/^\*+(?!\|)/, "").replace(/\*+$/, "");
    // eslint-disable-next-line no-control-regex
    if (/[^\x21-\x7e]/.test(filter) || filter.startsWith("||*")) return null;
    const letters = filter.replace(/[|^*]/g, "");
    if (letters.length < 4 && !(condition.initiatorDomains && !allow)) return null; // would match nearly everything
    if (letters) condition.urlFilter = filter;
    else if (!condition.initiatorDomains) return null;
  }

  if (allow && wholePage) {
    if (!condition.requestDomains && !condition.urlFilter) return null;
    delete condition.excludedResourceTypes;
    condition.resourceTypes = ["main_frame", "sub_frame"];
    return { priority: PRIORITY.allow, action: { type: "allowAllRequests" }, condition };
  }
  return {
    priority: allow ? PRIORITY.allow : important ? PRIORITY.important : PRIORITY.block,
    action: { type: allow ? "allow" : "block" },
    condition,
  };
}

/** Every rule of `lists`, with rules that differ only in the domain they block made one. */
export function filterRules(lists: string[]): Omit<DnrRule, "id">[] {
  const merged = new Map<string, Set<string>>();
  const single = new Map<string, Parsed>();
  for (const list of lists) {
    for (const line of list.split("\n")) {
      const rule = parseFilter(line);
      if (!rule) continue;
      const { requestDomains, ...rest } = rule.condition;
      const key = JSON.stringify({ ...rule, condition: rest });
      if (!requestDomains) single.set(key, rule);
      else {
        const seen = merged.get(key) ?? new Set();
        for (const d of requestDomains) seen.add(d);
        merged.set(key, seen);
      }
    }
  }
  const domains = [...merged].map(([key, hosts]) => {
    const rule = JSON.parse(key) as Parsed;
    return { ...rule, condition: { ...rule.condition, requestDomains: [...hosts].sort() } };
  });
  // What lets a request through comes first: were there ever too many rules, blocking less is the safe way to be wrong.
  const all = [...domains, ...single.values()];
  return [...all.filter((r) => r.action.type !== "block"), ...all.filter((r) => r.action.type === "block")];
}

/** Melon's own rules, there with or without a list. */
export function melonRules(): Omit<DnrRule, "id">[] {
  return [
    {
      priority: SITE_OFF + 1,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "sec-gpc", operation: "set", value: "1" }] },
      condition: { resourceTypes: EVERY_TYPE },
    },
    {
      priority: PRIORITY.block,
      action: { type: "redirect", redirect: { transform: { queryTransform: { removeParams: CLICK_IDS } } } },
      condition: { resourceTypes: ["main_frame"], domainType: "thirdParty", requestMethods: ["get"] },
    },
  ];
}

export function buildRules(lists: string[]): DnrRule[] {
  return [...melonRules(), ...filterRules(lists)]
    .slice(0, MAX_RULES)
    .map((rule, i) => ({ id: FIRST_RULE_ID + i, ...rule }));
}
