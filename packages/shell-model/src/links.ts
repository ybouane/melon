/**
 * Copied links leave without their tracking parameters. Port of macos/Sources/Melon/Browser/LinkCleaner.swift: only
 * parameters known to be trackers are removed, the rest of the link keeps its exact text, and anything that is not a
 * web URL is returned untouched.
 */

/** Dropped on every site. */
const NAMES = new Set(
  [
    // Ad-click ids
    "fbclid gclid gclsrc dclid gbraid wbraid gad_source gad_campaignid msclkid yclid",
    "twclid ttclid li_fat_id epik rdt_cid scid irclickid srsltid",
    // Email and marketing platforms
    "mc_cid mc_eid _hsenc _hsmi __hssc __hstc __hsfp hsctatracking mkt_tok",
    "vero_id vero_conv _kx ml_subscriber ml_subscriber_hash oly_anon_id oly_enc_id",
    "rb_clickid s_cid wickedid ck_subscriber_id",
    // Social share ids
    "igshid igsh _ga _gl ref_src ref_url trk trkCampaign sc_campaign",
    "sc_channel sc_content sc_medium sc_outcome sc_geo sc_country",
  ].flatMap((line) => line.split(" ")),
);
const PREFIXES = ["utm_", "pk_", "piwik_", "mtm_", "hsa_", "stm_", "itm_"];
/** Tracking only on particular sites; elsewhere these may be real parameters. */
const PER_HOST: ReadonlyArray<readonly [string, string]> = [
  ["amazon.", "pd_rd_r pd_rd_w pd_rd_wg pf_rd_p pf_rd_r pd_rd_i content-id spLa"],
  ["youtube.com", "feature pp si"],
  ["youtu.be", "feature pp si"],
  ["twitter.com", "s t"],
  ["x.com", "s t"],
  ["instagram.com", "img_index"],
  ["linkedin.com", "trackingId refId lipi midToken midSig trk eid"],
  ["tiktok.com", "_r _t is_from_webapp sender_device sender_web_id is_copy_url"],
  ["spotify.com", "context nd si"],
];

/** "x.com" matches itself and its subdomains (not box.com); "amazon." matches any Amazon storefront. */
function matches(host: string, key: string): boolean {
  if (key.endsWith(".")) return host.startsWith(key) || host.includes("." + key);
  return host === key || host.endsWith("." + key);
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function cleanLink(raw: string): string {
  // The text is cut apart by hand: re-serializing through URL would rewrite parts that were not asked to change.
  const parts = /^(https?:[^?#]*)\?([^#]*)(#.*)?$/is.exec(raw);
  if (!parts) return raw;
  const [, base = "", query = "", fragment = ""] = parts;
  let host: string;
  try {
    host = new URL(raw).hostname;
  } catch {
    return raw;
  }
  const site = new Set(PER_HOST.filter(([key]) => matches(host, key)).flatMap(([, names]) => names.split(" ")));
  const items = query.split("&").filter(Boolean);
  const kept = items.filter((item) => {
    const name = decoded(item.split("=")[0]!);
    const lower = name.toLowerCase();
    if (NAMES.has(name) || NAMES.has(lower) || site.has(name)) return false;
    return !PREFIXES.some((prefix) => lower.startsWith(prefix));
  });
  if (kept.length === items.length) return raw;
  return base + (kept.length ? "?" + kept.join("&") : "") + fragment;
}
