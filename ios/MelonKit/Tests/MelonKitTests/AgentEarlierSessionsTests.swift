import Foundation
import Testing
@testable import MelonKit

// Earlier sessions on the phone's start screen: what tapping a row does, the status line, and an older Core's list
// searched on the phone.

@Test func aRowOpenElsewhereOrWhoseFolderIsGoneSaysWhy() {
    let base = EarlierSession(provider: "claude", sessionId: "s", cwd: "/p", title: "Fix it")
    #expect(base.action == .pick)
    var open = base
    open.openIn = "Website"
    #expect(open.action == .blocked(short: "Open in Website", reason: "Already open in Website. Carry it on there."))
    var gone = base
    gone.missing = true
    gone.folder = "~/old"
    guard case .blocked(let short, _) = gone.action else { Issue.record("Claude can't move folders"); return }
    #expect(short == "Folder gone")
    gone.provider = "codex"
    #expect(gone.action == .moveToSpace(folder: "~/old"))
}

@Test func theStatusLineNamesWhoHoldsIt() {
    var s = EarlierSession(provider: "codex", sessionId: "s", cwd: "/p", title: "t", messageCount: 1, sourceLabel: "Codex app")
    #expect(s.detail == "Codex app · 1 message")
    s.availability = .init(state: "running_external", label: "Claude Code · Terminal")
    #expect(s.heldText == "Running in Claude Code · Terminal")
    s.inSpace = false
    s.folder = "~/x"
    #expect(s.otherFolder == "~/x")
}

@Test func anOlderCoresListIsSearchedOnThePhone() {
    var linked = EarlierSession(provider: "claude", sessionId: "a", cwd: "/p/app", title: "Login bug")
    linked.runId = "r1"
    let all = [
        linked,
        EarlierSession(provider: "claude", sessionId: "b", cwd: "/p/app", title: "Login page"),
        EarlierSession(provider: "codex", sessionId: "c", cwd: "/p/api", title: "Rate limits"),
    ]
    #expect(EarlierSessionSearch.filter(all, query: "").map(\.sessionId) == ["b", "c"])
    #expect(EarlierSessionSearch.filter(all, query: "LOGIN app").map(\.sessionId) == ["b"])
    #expect(EarlierSessionSearch.filter(all, query: "codex").map(\.sessionId) == ["c"])
}

@Test func aCoreRowDecodes() throws {
    let json: JSON = ["provider": "claude", "sessionId": "x", "cwd": "/p", "title": "T", "startedAt": 1, "updatedAt": 2,
                      "messageCount": 12, "availability": ["state": "open_external", "label": "Claude Code"]]
    let s = try json.decode(EarlierSession.self)
    #expect(s.messageCount == 12)
    #expect(s.heldText == "Open in Claude Code")
}
