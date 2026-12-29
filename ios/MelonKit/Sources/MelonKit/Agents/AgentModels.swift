import Foundation

/// How a model id reads in the picker and the composer chip, and which model and effort a thread or a new thread uses.
public enum AgentModelName {
    /// A model's display name: the provider's own label when it is a real name, else the id made readable.
    ///
    ///     display("claude-opus-5-5")              // "Opus 5.5"
    ///     display("claude-sonnet-4-5-20250929")   // "Sonnet 4.5"
    ///     display("gpt-5.2-codex")                // "GPT-5.2 Codex"
    ///     display("opus", label: "Opus")          // "Opus"
    public static func display(_ id: String, label: String? = nil) -> String {
        if let label = label?.trimmingCharacters(in: .whitespaces), !label.isEmpty, !looksLikeId(label) { return label }
        return pretty(id)
    }

    /// A label that is really an id ("claude-opus-5-5", "gpt-5.2-codex"): lowercase, no spaces, dashes.
    static func looksLikeId(_ s: String) -> Bool {
        !s.contains(" ") && s == s.lowercased() && (s.contains("-") || s.contains("_"))
    }

    /// The id made readable: provider prefix dropped, words capitalized, version numbers joined with dots, release dates
    /// left out, a context suffix (`[1m]`) kept as "(1M)".
    public static func pretty(_ raw: String) -> String {
        var id = raw.trimmingCharacters(in: .whitespaces)
        guard !id.isEmpty else { return L("Default") }
        var suffix = ""
        if let open = id.lastIndex(of: "["), id.hasSuffix("]") {
            let inner = id[id.index(after: open)..<id.index(before: id.endIndex)]
            if !inner.isEmpty { suffix = " (\(inner.uppercased()))" }
            id = String(id[..<open])
        }
        let lower = id.lowercased()
        if lower == "default" { return L("Default") + suffix }
        if lower.hasPrefix("anthropic/") || lower.hasPrefix("openai/") { id = String(id[id.index(after: id.firstIndex(of: "/")!)...]) }
        // OpenAI: "gpt-5.2-codex" → "GPT-5.2 Codex", "o4-mini" → "o4-mini".
        if id.lowercased().hasPrefix("gpt-") {
            var parts = id.split(separator: "-").map(String.init)
            parts.removeFirst()
            guard let version = parts.first else { return "GPT" + suffix }
            parts.removeFirst()
            let rest = parts.filter { !isDate($0) }.map(capitalized)
            return (["GPT-" + version] + rest).joined(separator: " ") + suffix
        }
        if id.range(of: #"^o\d"#, options: .regularExpression) != nil { return id + suffix }
        var tokens = id.split(whereSeparator: { $0 == "-" || $0 == "_" }).map(String.init)
        if tokens.first?.lowercased() == "claude", tokens.count > 1 { tokens.removeFirst() }
        tokens.removeAll(where: isDate)
        // Version numbers that follow each other are one version ("5-5" → "5.5"); an older id puts it first
        // ("3-5-sonnet" → "Sonnet 3.5").
        var words: [String] = []
        var version: [String] = []
        var versionAt: Int?
        for t in tokens {
            if t.allSatisfy(\.isNumber) || t.range(of: #"^\d+(\.\d+)*$"#, options: .regularExpression) != nil {
                if versionAt == nil { versionAt = words.count }
                version.append(t)
            } else {
                words.append(capitalized(t))
            }
        }
        if let at = versionAt, !version.isEmpty {
            let v = version.joined(separator: ".")
            // "3.5 Sonnet" (version before the family) reads "Sonnet 3.5".
            words.insert(v, at: at == 0 && !words.isEmpty ? 1 : at)
        }
        return words.joined(separator: " ") + suffix
    }

    private static func isDate(_ t: String) -> Bool { t.count == 8 && t.allSatisfy(\.isNumber) }

    private static func capitalized(_ t: String) -> String {
        switch t.lowercased() {
        case "gpt": return "GPT"
        case "mini", "max", "pro", "fast", "latest", "codex", "spark", "nano", "high", "low": return t.prefix(1).uppercased() + t.dropFirst().lowercased()
        default: return t.prefix(1).uppercased() + t.dropFirst()
        }
    }

    /// The family a Claude id names ("claude-opus-5-5" → "opus"), to match an id with a picker alias ("opus").
    public static func family(_ id: String) -> String? {
        var tokens = id.lowercased().split(separator: "-").map(String.init)
        if tokens.first == "claude" { tokens.removeFirst() }
        return tokens.first { !$0.allSatisfy(\.isNumber) }
    }
}

/// A model and a reasoning effort.
public struct AgentModelChoice: Sendable, Equatable, Codable {
    public var model: String?
    public var effort: String?
    public init(model: String? = nil, effort: String? = nil) { self.model = model; self.effort = effort }

    /// What `other` adds where this one says nothing.
    public func filled(from other: AgentModelChoice?) -> AgentModelChoice {
        AgentModelChoice(model: model ?? other?.model, effort: effort ?? other?.effort)
    }
}

/// Which model and effort to show and use (task: never fall back to a hardcoded default while something better is
/// known). The Core's `agents.defaults()` is the last model/effort used per provider, from any device; the phone also
/// remembers what it last used, for older Cores.
public enum AgentModelDefaults {
    /// `agents.defaults()` / `agent.defaults {defaults}`: `{claude: {model, effort}, codex: {…}}`.
    public static func parse(_ j: JSON?) -> [String: AgentModelChoice] {
        guard let o = j?.object else { return [:] }
        var out: [String: AgentModelChoice] = [:]
        for (provider, v) in o {
            let c = AgentModelChoice(model: v["model"]?.string.flatMap { $0.isEmpty ? nil : $0 },
                                     effort: v["effort"]?.string.flatMap { $0.isEmpty ? nil : $0 })
            if c.model != nil || c.effort != nil { out[provider] = c }
        }
        return out
    }

    /// An open thread: its own model and effort (as set or last used, on any device); what it doesn't say comes from
    /// the defaults of its provider.
    public static func forThread(model: String?, effort: String?, provider: String?,
                                 server: [String: AgentModelChoice], phone: [String: AgentModelChoice]) -> AgentModelChoice {
        let own = AgentModelChoice(model: model.flatMap { $0.isEmpty ? nil : $0 }, effort: effort.flatMap { $0.isEmpty ? nil : $0 })
        guard let provider else { return own }
        return own.filled(from: server[provider]).filled(from: phone[provider])
    }

    /// A new thread with `provider`: the Core's default for it, else what the phone last used with it.
    public static func forNewThread(provider: String, server: [String: AgentModelChoice], phone: [String: AgentModelChoice]) -> AgentModelChoice {
        (server[provider] ?? AgentModelChoice()).filled(from: phone[provider])
    }
}

/// What the phone last used per provider (the fallback when the Core doesn't have `agents.defaults`).
public struct AgentPhoneDefaults: @unchecked Sendable {
    let defaults: UserDefaults
    let key: String
    public init(defaults: UserDefaults = .standard, key: String = "melon.agentLastUsed") { self.defaults = defaults; self.key = key }

    public var all: [String: AgentModelChoice] {
        guard let d = defaults.data(forKey: key), let v = try? JSONDecoder().decode([String: AgentModelChoice].self, from: d) else { return [:] }
        return v
    }

    /// Remember a model and/or effort used with `provider` (nil leaves that part as it was).
    public func note(provider: String, model: String? = nil, effort: String? = nil) {
        guard !provider.isEmpty, provider != "mock" else { return }
        var a = all
        var c = a[provider] ?? AgentModelChoice()
        if let model, !model.isEmpty { c.model = model }
        if let effort, !effort.isEmpty { c.effort = effort }
        a[provider] = c
        if let d = try? JSONEncoder().encode(a) { defaults.set(d, forKey: key) }
    }
}
