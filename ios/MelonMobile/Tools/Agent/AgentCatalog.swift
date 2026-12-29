import Foundation
import MelonKit
import Observation

// MARK: - Models and providers

/// The agents a Space's computer can run and their models, as the desktop's picker sees them: `agents.platforms` for the
/// Space (providers belong to the machine the Space runs on), then each installed provider's real model list.
@Observable @MainActor
final class AgentCatalog {
    struct Model: Identifiable, Hashable {
        var id: String
        var label: String
        var harness: String
        var available: Bool
        var efforts: [String]
        var hidden: Bool
    }

    struct Provider: Identifiable, Hashable {
        var id: String
        var label: String
        var available: Bool
        var models: [Model]
        /// The subscription's usage windows the provider last reported on this machine (5-hour, weekly, …).
        var planLimits: [PlanLimit] = []
    }

    /// One usage window of the plan ("five_hour", "seven_day", …), as `agents.platforms` reports it.
    struct PlanLimit: Hashable {
        var window: String
        /// 0–1 of the window used.
        var used: Double
        var resetsAt: Date?
        /// When the provider last reported it (with a reply in some session on that machine).
        var at: Date?
    }

    /// The plan windows of the provider a conversation runs on (Claude first when unknown), unexpired.
    func planLimits(for provider: String?) -> [PlanLimit] {
        let p = providers.first(where: { $0.id == provider && !$0.planLimits.isEmpty }) ?? providers.first(where: { $0.id == "claude" && !$0.planLimits.isEmpty })
        let now = Date()
        return (p?.planLimits ?? []).filter { ($0.resetsAt ?? .distantFuture) > now }
    }

    @ObservationIgnored private var planFetchedAt: Date?
    /// The usage windows again (other sessions on the machine report them too), at most every 30 s unless `force`
    /// (the person tapped the meter).
    func refreshPlan(force: Bool = false) async {
        if !force, let at = planFetchedAt, Date().timeIntervalSince(at) < 30 { return }
        planFetchedAt = Date()
        // A forced refresh (the person tapped the meter) asks the providers themselves, not only what sessions reported.
        var args: [String: JSON] = ["spaceId": .string(spaceId)]
        if force || providers.allSatisfy({ $0.planLimits.isEmpty }) { args["refreshUsage"] = .bool(true) }
        guard let list = try? await session.call("agents.platforms", .object(args)).array else { return }
        for j in list {
            guard let id = j["id"]?.string, let i = providers.firstIndex(where: { $0.id == id }) else { continue }
            let fresh = Self.planLimits(j)
            if providers[i].planLimits != fresh { providers[i].planLimits = fresh }
        }
    }

    nonisolated private static func planLimits(_ j: JSON) -> [PlanLimit] {
        (j["planLimits"]?.array ?? []).compactMap { l in
            guard let w = l["window"]?.string, let used = l["used"]?.number, used.isFinite else { return nil }
            return PlanLimit(window: w, used: max(0, used), resetsAt: l["resetsAt"]?.number.map { Date(timeIntervalSince1970: $0 / 1000) },
                             at: l["at"]?.number.flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil })
        }
    }

    private(set) var providers: [Provider] = []
    private(set) var loading = false
    private(set) var error: String?
    /// The last model/effort used per provider, from any device (`agents.defaults`): what new threads start with.
    private(set) var defaults: [String: AgentModelChoice] = [:]
    /// What this phone last used per provider (older Cores have no `agents.defaults`).
    let phone = AgentPhoneDefaults()

    let session: RemoteSession
    let spaceId: String

    init(session: RemoteSession, spaceId: String) {
        self.session = session
        self.spaceId = spaceId
    }

    func load() async {
        guard providers.isEmpty, !loading else { return }
        loading = true
        defer { loading = false }
        Task { await loadDefaults() }
        do {
            let list = try await session.call("agents.platforms", ["spaceId": .string(spaceId)]).array ?? []
            providers = list.compactMap(Self.provider)
            error = nil
        } catch {
            self.error = error.localizedDescription
            return
        }
        // The real model lists, for the providers that are installed.
        await withTaskGroup(of: (String, [Model]).self) { group in
            for p in providers where p.available {
                group.addTask { [session, spaceId] in
                    let r = try? await session.call("agents.detectModels", ["platform": .string(p.id), "spaceId": .string(spaceId)])
                    return (p.id, (r?.array ?? []).compactMap(Self.model))
                }
            }
            for await (id, models) in group where !models.isEmpty {
                if let i = providers.firstIndex(where: { $0.id == id }) { providers[i].models = models }
            }
        }
    }

    func loadDefaults() async {
        guard let r = try? await session.call("agents.defaults", [:]) else { return }
        defaults = AgentModelDefaults.parse(r)
    }

    /// Follows `agent.defaults`, and loads again after a failure once the link is back (a list that failed while the
    /// link was being replaced must not stay an error).
    func watch() async {
        for await e in session.events() {
            switch e.name {
            case "agent.defaults": defaults = AgentModelDefaults.parse(e.payload["defaults"])
            case "melon.reconnected", "melon.resync":
                await loadDefaults()
                if error != nil || providers.isEmpty { await load() }
            default: break
            }
        }
    }

    nonisolated private static func provider(_ j: JSON) -> Provider? {
        guard let id = j["id"]?.string else { return nil }
        return Provider(id: id, label: j["label"]?.string ?? id, available: j["available"]?.bool ?? false,
                        models: (j["models"]?.array ?? []).compactMap(model), planLimits: planLimits(j))
    }

    nonisolated private static func model(_ j: JSON) -> Model? {
        guard let id = j["id"]?.string else { return nil }
        return Model(id: id, label: AgentModelName.display(id, label: j["label"]?.string), harness: j["harness"]?.string ?? "", available: j["available"]?.bool ?? true,
                     efforts: (j["efforts"]?.array ?? []).compactMap(\.string), hidden: j["hidden"]?.bool ?? false)
    }

    /// The listed model with this id; else the listed alias of its family ("claude-opus-5-5" is "opus" in Claude's
    /// own list), so a thread's full id still finds its provider and efforts.
    func model(id: String?) -> Model? {
        guard let id, !id.isEmpty else { return nil }
        for p in providers { if let m = p.models.first(where: { $0.id == id }) { return m } }
        guard let fam = AgentModelName.family(id), id.lowercased().hasPrefix("claude-") || ["opus", "sonnet", "haiku", "fable"].contains(fam) else { return nil }
        for p in providers { if let m = p.models.first(where: { $0.id.lowercased() == fam || AgentModelName.family($0.id) == fam }) { return m } }
        return nil
    }

    /// The provider a model belongs to (by harness, else by listing).
    func provider(of modelId: String?) -> Provider? {
        guard let m = model(id: modelId) else { return nil }
        return providers.first { $0.id == m.harness } ?? providers.first { $0.models.contains(m) }
    }

    /// A readable name for a model id, even before the lists load.
    func label(for modelId: String?) -> String {
        guard let modelId, !modelId.isEmpty else { return L("Default") }
        // Exactly listed: its label. A full id (a thread's) reads as itself ("Opus 5.5"), not as its alias.
        for p in providers { if let m = p.models.first(where: { $0.id == modelId }) { return m.label } }
        return AgentModelName.display(modelId)
    }

    /// Reasoning levels and whether extended thinking can be switched, as the desktop offers them per harness.
    /// `current`: the effort in use (set on another device, or a level this list doesn't name) stays offered, so the
    /// picker shows it instead of falling back to another level.
    static func caps(for model: Model?, current: String? = nil) -> (efforts: [String], thinking: Bool) {
        let known = ["low", "medium", "high", "xhigh", "max"]
        let own = (model?.efforts ?? []).filter(known.contains)
        let claude = model?.harness == "claude"
        var out: (efforts: [String], thinking: Bool)
        if own.count > 1 { out = (own, claude) }
        else if claude || model == nil { out = (["low", "medium", "high", "max"], true) }
        else { out = (["low", "medium", "high"], false) }
        if let current, !current.isEmpty, !out.efforts.contains(current) {
            let order = known.firstIndex(of: current) ?? known.count
            let at = out.efforts.firstIndex { (known.firstIndex(of: $0) ?? 0) > order } ?? out.efforts.count
            out.efforts.insert(current, at: at)
        }
        return out
    }

    static func effortTitle(_ e: String) -> String {
        switch e {
        case "xhigh": "XHigh"
        case "max": L("Max")
        default: e.prefix(1).uppercased() + e.dropFirst()
        }
    }
}

/// An agent provider as people know it (the web pane's PLATFORM_NAMES).
func agentProviderName(_ id: String) -> String {
    ["claude": "Claude Code", "codex": "Codex", "cursor": "Grok Build", "antigravity": "Antigravity",
     "opencode": "OpenCode"][id] ?? id.capitalized
}
