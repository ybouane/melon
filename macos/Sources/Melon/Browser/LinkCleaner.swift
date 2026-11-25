import Foundation

/// Copied links leave without their tracking parameters (utm_*, fbclid, gclid…), as Brave and Safari's Copy Link
/// Without Tracking do. Only parameters known to be trackers are removed, so a link still opens the same page; anything
/// that isn't a web URL is returned untouched.
enum LinkCleaner {
    /// Parameters dropped on every site.
    static let names: Set<String> = [
        // Ad-click ids
        "fbclid", "gclid", "gclsrc", "dclid", "gbraid", "wbraid", "gad_source", "gad_campaignid", "msclkid", "yclid",
        "twclid", "ttclid", "li_fat_id", "epik", "rdt_cid", "scid", "irclickid", "srsltid",
        // Email and marketing platforms
        "mc_cid", "mc_eid", "_hsenc", "_hsmi", "__hssc", "__hstc", "__hsfp", "hsctatracking", "mkt_tok",
        "vero_id", "vero_conv", "_kx", "ml_subscriber", "ml_subscriber_hash", "oly_anon_id", "oly_enc_id",
        "rb_clickid", "s_cid", "wickedid", "ck_subscriber_id",
        // Social share ids
        "igshid", "igsh", "_ga", "_gl", "ref_src", "ref_url", "trk", "trkCampaign", "sc_campaign",
        "sc_channel", "sc_content", "sc_medium", "sc_outcome", "sc_geo", "sc_country",
    ]
    /// Parameter prefixes dropped on every site.
    static let prefixes = ["utm_", "pk_", "piwik_", "mtm_", "hsa_", "stm_", "itm_"]
    /// Parameters that only mean tracking on particular sites (elsewhere they may be real).
    static let perHost: [String: Set<String>] = [
        "amazon.": ["pd_rd_r", "pd_rd_w", "pd_rd_wg", "pf_rd_p", "pf_rd_r", "pd_rd_i", "content-id", "spLa"],
        "youtube.com": ["feature", "pp", "si"],
        "youtu.be": ["feature", "pp", "si"],
        "twitter.com": ["s", "t"],
        "x.com": ["s", "t"],
        "instagram.com": ["img_index"],
        "linkedin.com": ["trackingId", "refId", "lipi", "midToken", "midSig", "trk", "eid"],
        "tiktok.com": ["_r", "_t", "is_from_webapp", "sender_device", "sender_web_id", "is_copy_url"],
        "spotify.com": ["context", "nd", "si"],
    ]

    static func clean(_ raw: String) -> String {
        guard var c = URLComponents(string: raw), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let items = c.queryItems, !items.isEmpty else { return raw }
        let host = (c.host ?? "").lowercased()
        let siteNames = perHost.filter { Self.matches(host, $0.key) }.values.reduce(into: Set<String>()) { $0.formUnion($1) }
        let kept = items.filter { item in
            let n = item.name
            let lower = n.lowercased()
            if names.contains(n) || names.contains(lower) || siteNames.contains(n) { return false }
            return !prefixes.contains { lower.hasPrefix($0) }
        }
        guard kept.count != items.count else { return raw }
        c.percentEncodedQuery = kept.isEmpty ? nil : percentEncodedQuery(raw, keeping: Set(kept.map(\.name)))
        return c.string ?? raw
    }

    /// "x.com" matches x.com and its subdomains (not box.com); "amazon." matches any Amazon storefront.
    static func matches(_ host: String, _ key: String) -> Bool {
        if key.hasSuffix(".") { return host.hasPrefix(key) || host.contains("." + key) }
        return host == key || host.hasSuffix("." + key)
    }

    /// The original query's own text for the parameters kept, so their encoding stays exactly as it was.
    private static func percentEncodedQuery(_ raw: String, keeping names: Set<String>) -> String? {
        guard let q = URLComponents(string: raw)?.percentEncodedQuery else { return nil }
        let parts = q.split(separator: "&", omittingEmptySubsequences: true).filter { part in
            let name = String(part.split(separator: "=", maxSplits: 1).first ?? "")
            return names.contains(name.removingPercentEncoding ?? name)
        }
        return parts.isEmpty ? nil : parts.joined(separator: "&")
    }
}
