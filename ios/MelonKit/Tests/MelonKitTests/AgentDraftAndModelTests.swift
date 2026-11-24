import Foundation
import Testing
@testable import MelonKit

// Model names, the model/effort a thread or a new thread uses, and the composer draft's no-clobber sync.

// MARK: - Model names

@Test(arguments: [
    ("claude-opus-5-5", "Opus 5.5"),
    ("claude-sonnet-5-5", "Sonnet 5.5"),
    ("claude-haiku-5-5", "Haiku 5.5"),
    ("claude-fable-5-2", "Fable 5.2"),
    ("sonnet-5-5", "Sonnet 5.5"),
    ("fable-5-2", "Fable 5.2"),
    ("claude-opus-4-1-20250805", "Opus 4.1"),
    ("claude-sonnet-4-5-20250929", "Sonnet 4.5"),
    ("claude-3-5-sonnet-20241022", "Sonnet 3.5"),
    ("claude-opus-5-5[1m]", "Opus 5.5 (1M)"),
    ("opus", "Opus"),
    ("default", "Default"),
    ("gpt-5.2-codex", "GPT-5.2 Codex"),
    ("gpt-5.1-codex-max", "GPT-5.1 Codex Max"),
    ("gpt-5-codex-mini", "GPT-5 Codex Mini"),
    ("gpt-5", "GPT-5"),
    ("gpt-4o", "GPT-4o"),
    ("o3", "o3"),
    ("o4-mini", "o4-mini"),
    ("codex-mini-latest", "Codex Mini Latest"),
])
func modelIdsReadAsNames(_ id: String, _ name: String) {
    #expect(AgentModelName.display(id) == name)
}

@Test func aProviderLabelWinsUnlessItIsTheIdAgain() {
    #expect(AgentModelName.display("opus", label: "Opus (recommended)") == "Opus (recommended)")
    #expect(AgentModelName.display("gpt-5.2-codex", label: "gpt-5.2-codex") == "GPT-5.2 Codex")
    #expect(AgentModelName.display("claude-opus-5-5", label: "") == "Opus 5.5")
    #expect(AgentModelName.family("claude-opus-5-5") == "opus")
    #expect(AgentModelName.family("sonnet") == "sonnet")
}

// MARK: - Model and effort

@Test func aThreadKeepsItsOwnModelAndEffortAndFillsTheRestFromDefaults() {
    let server = AgentModelDefaults.parse(["claude": ["model": "claude-sonnet-5-5", "effort": "xhigh"], "codex": ["model": "gpt-5.2-codex"]])
    let phone = ["claude": AgentModelChoice(model: "claude-haiku-5-5", effort: "low"), "codex": AgentModelChoice(effort: "medium")]
    // As set on the desktop.
    #expect(AgentModelDefaults.forThread(model: "claude-opus-5-5", effort: "max", provider: "claude", server: server, phone: phone)
            == AgentModelChoice(model: "claude-opus-5-5", effort: "max"))
    // Only the model known: the effort last used with Claude.
    #expect(AgentModelDefaults.forThread(model: "claude-opus-5-5", effort: nil, provider: "claude", server: server, phone: phone)
            == AgentModelChoice(model: "claude-opus-5-5", effort: "xhigh"))
    // New threads: the Core's defaults first, then what the phone last used.
    #expect(AgentModelDefaults.forNewThread(provider: "claude", server: server, phone: phone) == AgentModelChoice(model: "claude-sonnet-5-5", effort: "xhigh"))
    #expect(AgentModelDefaults.forNewThread(provider: "codex", server: server, phone: phone) == AgentModelChoice(model: "gpt-5.2-codex", effort: "medium"))
    #expect(AgentModelDefaults.forNewThread(provider: "claude", server: [:], phone: phone) == AgentModelChoice(model: "claude-haiku-5-5", effort: "low"))
    #expect(AgentModelDefaults.parse(.null).isEmpty)
}

@Test func thePhoneRemembersWhatItLastUsedPerProvider() throws {
    let d = try #require(UserDefaults(suiteName: "melon-test-\(UUID().uuidString)"))
    let p = AgentPhoneDefaults(defaults: d)
    p.note(provider: "claude", model: "claude-opus-5-5")
    p.note(provider: "claude", effort: "high")
    p.note(provider: "mock", model: "mock")
    #expect(p.all == ["claude": AgentModelChoice(model: "claude-opus-5-5", effort: "high")])
}

// MARK: - Draft rules

@Test func aRemoteDraftIsAppliedOnlyWhenNotFocusedAndNothingWasTyped() {
    var s = AgentDraftState()
    // Unfocused, clean: applied.
    let r1 = s.receive(text: "from the Mac", rev: 1, focused: false)
    #expect(r1)
    #expect(s.text == "from the Mac" && s.rev == 1 && !s.dirty)
    // Focused: never replaced.
    let r2 = s.receive(text: "newer", rev: 2, focused: true)
    #expect(!r2)
    #expect(s.text == "from the Mac")
    // Typed here (dirty), unfocused: kept.
    s.edit("from the Mac, and the phone")
    let r3 = s.receive(text: "newer", rev: 2, focused: false)
    #expect(!r3)
    #expect(s.text == "from the Mac, and the phone")
    // An older or repeated rev changes nothing.
    var t = AgentDraftState(text: "a", synced: "a", rev: 5)
    let r4 = t.receive(text: "old", rev: 4, focused: false)
    #expect(!r4)
    let r5 = t.receive(text: "same rev", rev: 5, focused: false)
    #expect(!r5)
    #expect(t.text == "a")
    // The same text (our own save echoed) only moves the rev, even while focused.
    t.edit("ab")
    let r6 = t.receive(text: "ab", rev: 6, focused: true)
    #expect(!r6)
    #expect(t.rev == 6 && !t.dirty)
}

@Test func aConflictKeepsTheLocalTextAndRebasesTheNextSave() {
    var s = AgentDraftState(text: "", synced: "", rev: 3)
    s.edit("mine")
    #expect(s.pendingSave! == ("mine", 3))
    s.conflict(sent: "mine", current: ("theirs", 4))
    #expect(s.text == "mine")
    #expect(s.pendingSave! == ("mine", 4))
    // A remote draft at that rev doesn't overwrite it either.
    let r7 = s.receive(text: "theirs", rev: 4, focused: false)
    #expect(!r7)
    s.saved("mine", rev: 5)
    #expect(!s.dirty && s.rev == 5)
    // A retried save whose first attempt landed.
    var r = AgentDraftState(text: "x", synced: "", rev: 1)
    r.conflict(sent: "x", current: ("x", 2))
    #expect(!r.dirty && r.rev == 2)
}

@Test func aDraftClearedElsewhereIsClearedHereUnlessTypedSince() {
    var s = AgentDraftState(text: "sent on the Mac", synced: "sent on the Mac", rev: 2)
    let r8 = s.receive(text: "", rev: 3, focused: false)
    #expect(r8)
    #expect(s.text.isEmpty)
    var n = AgentDraftState(text: "old", synced: "old", rev: 2)
    let r9 = n.receiveNone(focused: false)
    #expect(r9 && n.text.isEmpty)
    var typed = AgentDraftState(text: "old!", synced: "old", rev: 2)
    let r10 = typed.receiveNone(focused: false)
    #expect(!r10 && typed.text == "old!")
    s.edit("next")
    s.sent()
    #expect(s.text.isEmpty && !s.dirty)
}

// MARK: - Draft sync against a Core

private final class DraftCore: RemoteSession, @unchecked Sendable {
    let environmentId = "fake"
    let lock = NSLock()
    var text = "", rev = 0
    var setCalls: [JSON] = []
    var supports = true
    func call(_ method: String, _ params: JSON) async throws -> JSON {
        try lock.withLock {
            guard supports || !method.contains("raft") else { throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)") }
            switch method {
            case "agents.draft":
                return text.isEmpty ? .null : ["text": .string(text), "rev": .number(Double(rev)), "deviceId": "mac", "updatedAt": 0]
            case "agents.setDraft":
                setCalls.append(params)
                let base = params["baseRev"]?.int ?? -1
                let t = params["text"]?.string ?? ""
                guard base == rev || (base == 0 && text.isEmpty) else {
                    return ["conflict": true, "current": ["text": .string(text), "rev": .number(Double(rev)), "deviceId": "mac", "updatedAt": 0]]
                }
                if t != text { rev += 1; text = t }
                return ["rev": .number(Double(rev))]
            default: return .null
            }
        }
    }
    func events() -> AsyncStream<RemoteEvent> { AsyncStream { _ in } }
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        throw MelonKitError.notImplemented("terminal")
    }
    func remoteEdit(_ t: String) { lock.withLock { text = t; rev += 1 } }
}

@MainActor private func waitFor(_ what: String, timeout: Double = 3, _ cond: () -> Bool) async {
    let end = Date().addingTimeInterval(timeout)
    while !cond(), Date() < end { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(cond(), "timed out waiting for \(what)")
}

@MainActor @Test func aDraftIsKeptLocallyAndSavedWithoutClobberingAnotherDevice() async throws {
    let d = try #require(UserDefaults(suiteName: "melon-test-\(UUID().uuidString)"))
    let store = AgentDraftStore(defaults: d)
    let core = DraftCore()
    core.remoteEdit("started on the Mac")
    let sync = AgentDraftSync(threadId: "th1", session: core, store: store, deviceId: "phone")
    sync.debounce = .milliseconds(20)
    await sync.fetch()
    #expect(sync.text == "started on the Mac")

    // Typing here: kept locally at once, saved on top of the Mac's rev.
    sync.focused = true
    sync.text = "started on the Mac, finished here"
    #expect(AgentDraftSync(threadId: "th1", session: nil, store: store).text == "started on the Mac, finished here")
    await waitFor("the save") { core.text == "started on the Mac, finished here" }
    #expect(core.setCalls.first?["baseRev"]?.int == 1)

    // The Mac edits while the phone is still focused: nothing replaced; the next keystroke conflicts and keeps local.
    core.remoteEdit("Mac rewrote it")
    sync.receive(text: "Mac rewrote it", rev: core.rev)
    #expect(sync.text == "started on the Mac, finished here")
    sync.text = "started on the Mac, finished here!"
    await waitFor("the rebased save") { core.text == "started on the Mac, finished here!" }
    #expect(sync.text == "started on the Mac, finished here!")

    // Focus leaves, nothing typed: the next remote draft applies.
    sync.focused = false
    try await Task.sleep(for: .milliseconds(60))
    core.remoteEdit("Mac again")
    sync.receive(text: "Mac again", rev: core.rev)
    #expect(sync.text == "Mac again")

    // Sent: the composer is empty, and an older Core keeps drafts on the phone.
    sync.sent()
    #expect(sync.text.isEmpty)
    let old = DraftCore()
    old.supports = false
    let local = AgentDraftSync(threadId: "th2", session: old, store: store, deviceId: "phone")
    await local.fetch()
    #expect(!local.remote)
    local.text = "only here"
    #expect(AgentDraftSync(threadId: "th2", session: nil, store: store).text == "only here")
}
