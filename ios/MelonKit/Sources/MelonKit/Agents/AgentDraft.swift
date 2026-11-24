import Foundation
import Observation

/// A thread's composer draft on this device, against the Core's shared draft (`agents.draft`, `agents.setDraft`,
/// `agent.draft`). The rules:
///
/// - What is typed is kept locally at once (it survives switching tabs, threads and the app being suspended).
/// - A draft from another device replaces the text only when the composer isn't focused AND the text is still the
///   one last synced (nothing typed here since). Text is never replaced while someone types.
/// - Saves are compare-and-set on `rev`. A conflict keeps the local text; the next save is based on the newer rev, so
///   it replaces the other device's draft (the person typed here last).
///
/// Pure and value-typed (tested without a session); `AgentDraftSync` does the I/O.
public struct AgentDraftState: Sendable, Equatable, Codable {
    /// What the composer shows.
    public internal(set) var text = ""
    /// The text as last agreed with the Core (saved, or received).
    public internal(set) var synced = ""
    /// The Core's rev that `synced` belongs to (the base of the next save).
    public internal(set) var rev = 0

    public init(text: String = "", synced: String = "", rev: Int = 0) {
        self.text = text
        self.synced = synced
        self.rev = rev
    }

    /// Typed here and not saved yet.
    public var dirty: Bool { text != synced }

    /// The person typed.
    public mutating func edit(_ t: String) { text = t }

    /// A draft from the Core (snapshot, `agents.draft`, `agent.draft`; `""` = cleared). Returns whether the composer's
    /// text changed.
    @discardableResult
    public mutating func receive(text remote: String, rev r: Int, focused: Bool) -> Bool {
        guard r > rev else { return false }
        // Already what we show (our own save echoed, the same text typed on both): just take the rev.
        if remote == text {
            rev = r
            synced = remote
            return false
        }
        guard !focused, text == synced else { return false }
        rev = r
        text = remote
        synced = remote
        return true
    }

    /// The Core has no draft (`agents.draft` → null): another device sent or cleared it. Cleared here too unless
    /// something was typed here since, or the composer is focused.
    @discardableResult
    public mutating func receiveNone(focused: Bool) -> Bool {
        guard !focused, text == synced, !text.isEmpty else { return false }
        text = ""
        synced = ""
        return true
    }

    /// What to save, if anything.
    public var pendingSave: (text: String, baseRev: Int)? { dirty ? (text, rev) : nil }

    /// The Core took `sent` as `rev`.
    public mutating func saved(_ sent: String, rev r: Int) {
        guard r >= rev else { return }
        rev = r
        synced = sent
    }

    /// The save of `sent` conflicted: the Core holds `current` (no draft at all = `("", 0)`). Local text is kept; the
    /// next save goes on top of the current rev.
    public mutating func conflict(sent: String, current c: (text: String, rev: Int)) {
        // A retried save whose first attempt did land.
        if c.text == sent, c.rev > 0 { saved(sent, rev: c.rev); return }
        rev = c.rev
        // `synced` stays: the text differs from it, so the other device's draft isn't applied over it, and it's saved.
        if text == synced { synced = c.text }
    }

    /// Sent as a message: the composer is empty, and the Core clears its draft itself.
    public mutating func sent() {
        text = ""
        synced = ""
    }
}

/// Where drafts are kept on the phone: one entry per thread (and per new-session composer).
public struct AgentDraftStore: @unchecked Sendable {
    let defaults: UserDefaults
    let prefix: String
    public init(defaults: UserDefaults = .standard, prefix: String = "melon.agentDraft.") { self.defaults = defaults; self.prefix = prefix }

    public func load(_ key: String) -> AgentDraftState? {
        guard let d = defaults.data(forKey: prefix + key) else { return nil }
        return try? JSONDecoder().decode(AgentDraftState.self, from: d)
    }

    public func save(_ key: String, _ s: AgentDraftState) {
        if s.text.isEmpty && s.synced.isEmpty && s.rev == 0 { defaults.removeObject(forKey: prefix + key); return }
        if let d = try? JSONEncoder().encode(s) { defaults.set(d, forKey: prefix + key) }
    }

    /// This install's id in `agents.setDraft` (who wrote a draft).
    public static func deviceId(_ defaults: UserDefaults = .standard) -> String {
        if let id = defaults.string(forKey: "melon.agentDraftDevice") { return id }
        let id = "ios-" + UUID().uuidString.lowercased()
        defaults.set(id, forKey: "melon.agentDraftDevice")
        return id
    }
}

/// The composer draft of one thread, kept locally and synced with the Core (see `AgentDraftState` for the rules).
/// `AgentThreadClient` owns one and feeds it the snapshot's `draft` and `agent.draft` events.
@Observable @MainActor
public final class AgentDraftSync {
    public let threadId: String
    public private(set) var state: AgentDraftState
    /// The composer's text. Setting it is the person typing.
    public var text: String {
        get { state.text }
        set { edit(newValue) }
    }
    /// Whether the composer has focus (no remote text is applied while it does).
    public var focused = false {
        didSet {
            guard focused != oldValue, !focused else { return }
            // Typing paused: save now, and take a draft that came meanwhile if nothing was typed.
            if let p = held { held = nil; receive(text: p.text, rev: p.rev) }
            saveSoon(after: .zero)
        }
    }
    /// The Core can't share drafts (an older one): they stay on this phone.
    public private(set) var remote = true

    @ObservationIgnored private let session: RemoteSession?
    @ObservationIgnored private let store: AgentDraftStore
    @ObservationIgnored private let deviceId: String
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var saving = false
    @ObservationIgnored private var conflicts = 0
    /// A remote draft that arrived while it couldn't be applied (focused): tried again when focus leaves.
    @ObservationIgnored private var held: (text: String, rev: Int)?
    /// Waits after the last keystroke before saving.
    @ObservationIgnored var debounce: Duration = .milliseconds(600)
    /// The Core has answered for this thread at least once (its draft is known), so a save can't clobber an unseen one.
    @ObservationIgnored private var known = false

    public init(threadId: String, session: RemoteSession?, store: AgentDraftStore = AgentDraftStore(), deviceId: String? = nil) {
        self.threadId = threadId
        self.session = session
        self.store = store
        self.deviceId = deviceId ?? AgentDraftStore.deviceId()
        state = store.load(threadId) ?? AgentDraftState()
    }

    public func edit(_ t: String) {
        guard t != state.text else { return }
        state.edit(t)
        persist()
        saveSoon(after: debounce)
    }

    /// The Core's draft (`nil` = none).
    public func receive(text: String?, rev: Int) {
        known = true
        if let text {
            if !state.receive(text: text, rev: rev, focused: focused), rev > state.rev { held = (text, rev) }
        } else {
            state.receiveNone(focused: focused)
        }
        persist()
        if state.dirty { saveSoon(after: focused ? debounce : .zero) }
    }

    /// The snapshot's (or `agents.draft`'s) draft JSON: `{text, rev, …}` or null.
    public func receive(json j: JSON?) {
        guard let j, j != .null else { receive(text: nil, rev: 0); return }
        receive(text: j["text"]?.string ?? "", rev: j["rev"]?.int ?? 0)
    }

    /// The message was sent: the composer is empty (the Core clears its draft when it takes the prompt).
    public func sent() {
        saveTask?.cancel()
        saveTask = nil
        held = nil
        state.sent()
        persist()
    }

    /// The Core doesn't have drafts: local only.
    public func localOnly() {
        remote = false
        saveTask?.cancel()
        saveTask = nil
    }

    /// Ask the Core for the draft (a replay or an older answer didn't carry it).
    public func fetch() async {
        guard remote, let session else { return }
        do {
            let r = try await session.call("agents.draft", ["threadId": .string(threadId)])
            receive(json: r)
        } catch where AgentRPC.isUnknownMethod(error) {
            localOnly()
        } catch {}
    }

    private func persist() { store.save(threadId, state) }

    private func saveSoon(after delay: Duration) {
        guard remote, session != nil, known, state.dirty else { return }
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled else { return }
            await self?.save()
        }
    }

    func save() async {
        guard remote, let session, !saving, let p = state.pendingSave else { return }
        saving = true
        defer { saving = false }
        do {
            let r = try await session.call("agents.setDraft", ["threadId": .string(threadId), "text": .string(p.text),
                                                               "baseRev": .number(Double(p.baseRev)), "deviceId": .string(deviceId)])
            if r["conflict"]?.bool == true {
                conflicts += 1
                let c = r["current"].flatMap { $0 == .null ? nil : $0 }
                state.conflict(sent: p.text, current: c.map { ($0["text"]?.string ?? "", $0["rev"]?.int ?? 0) } ?? ("", 0))
            } else if let rev = r["rev"]?.int {
                conflicts = 0
                state.saved(p.text, rev: rev)
            }
            persist()
        } catch where AgentRPC.isUnknownMethod(error) {
            localOnly()
            return
        } catch {
            return   // kept locally; saved again with the next keystroke or answer
        }
        // Typed meanwhile, or the conflict left text to save on top of the newer rev (a few times at most in a row).
        if state.dirty, conflicts < 4, !Task.isCancelled { saveSoon(after: focused ? debounce : .milliseconds(50)) }
    }
}
