import SwiftUI
import MelonKit

/// The start screen's way back into a session, as on the desktop: this Space's recent Melon sessions, and the Claude
/// Code / Codex sessions started outside Melon in this Space's folder (searchable, paged by the Core). Picking either
/// opens it in this tab.
struct AgentResumeSections: View {
    let ctx: ToolContext
    let open: (String) -> Void
    /// Told once both lists have loaded: whether there's anything to carry on.
    var loaded: (Bool) -> Void = { _ in }
    @State private var told = false

    @State private var runs: [AgentRun] = []
    @State private var earlier: [EarlierSession] = []
    @State private var hasMore = false
    @State private var loading = true
    @State private var query = ""
    @State private var error: String?
    @State private var picking: String?
    @State private var rowError: (id: String, text: String)?
    @State private var confirmMove: String?
    @State private var searchSeq = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if !runs.isEmpty { recent }
            if loading || !earlier.isEmpty || !query.isEmpty || error != nil { earlierSection }
        }
        .task {
            async let r: Void = loadRuns()
            async let e: Void = loadEarlier(reset: true)
            _ = await (r, e)
            if !told {
                told = true
                loaded(!runs.isEmpty || !earlier.isEmpty)
            }
        }
        .onChange(of: query) {
            Task {
                // Typing settles before the Core is asked.
                let q = query
                try? await Task.sleep(for: .milliseconds(250))
                guard q == query else { return }
                await loadEarlier(reset: true)
            }
        }
    }

    // MARK: Recent (Melon sessions in this Space)

    private var recent: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Recent").font(.headline)
            VStack(spacing: 0) {
                ForEach(Array(runs.prefix(6).enumerated()), id: \.element.id) { i, r in
                    if i > 0 { Divider().padding(.leading, 44) }
                    Button { Haptics.tap(); open(r.id) } label: {
                        HStack(spacing: 10) {
                            ProviderGlyph(provider: r.adapter)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.title?.isEmpty == false ? r.title! : "Untitled session").lineLimit(1).foregroundStyle(.primary)
                                Text(runDetail(r)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            if r.state == "thinking" || r.state == "running" { ProgressView().controlSize(.small) }
                            if let t = r.endedAt ?? r.startedAt {
                                Text(RelativeTime.string(Date(timeIntervalSince1970: t / 1000))).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal, 14).padding(.vertical, 11)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
        }
    }

    private func runDetail(_ r: AgentRun) -> String {
        let who = r.adapter == "codex" ? "Codex" : r.adapter == "claude" ? "Claude Code" : r.adapter.capitalized
        switch r.state {
        case "thinking", "running": return "\(who) · Working"
        case "waiting": return "\(who) · Needs you"
        case "error": return "\(who) · Failed"
        default: return who
        }
    }

    // MARK: Earlier sessions (started outside Melon)

    private var earlierSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Earlier Sessions").font(.headline)
                Text("Claude Code and Codex sessions from this folder on \(ctx.computer). Pick one to carry it on here.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Search sessions", text: $query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                if !query.isEmpty {
                    Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .glassEffect(.regular, in: .capsule)

            VStack(spacing: 0) {
                ForEach(Array(earlier.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Divider().padding(.leading, 44) }
                    earlierRow(s)
                }
                if loading && earlier.isEmpty {
                    HStack { ProgressView(); Text("Looking for sessions…").foregroundStyle(.secondary) }
                        .font(.subheadline).padding(14).frame(maxWidth: .infinity, alignment: .leading)
                } else if earlier.isEmpty, error == nil {
                    Text(query.isEmpty ? "No earlier sessions in this folder." : "No session matches \u{201C}\(query)\u{201D}.")
                        .font(.subheadline).foregroundStyle(.secondary).padding(14).frame(maxWidth: .infinity, alignment: .leading)
                }
                if hasMore {
                    Divider()
                    Button { Task { await loadEarlier(reset: false) } } label: {
                        HStack { if loading { ProgressView().controlSize(.small) }; Text("Show More") }
                            .frame(maxWidth: .infinity).padding(12)
                    }
                    .disabled(loading)
                }
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder private func earlierRow(_ s: EarlierSession) -> some View {
        let action = s.action
        VStack(alignment: .leading, spacing: 8) {
            Button { tap(s) } label: {
                HStack(spacing: 10) {
                    ProviderGlyph(provider: s.provider)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(s.title).lineLimit(2).foregroundStyle(blocked(action) ? .secondary : .primary)
                        if let f = s.otherFolder {
                            Label(f, systemImage: "folder").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Text(status(s, action)).font(.caption).lineLimit(1)
                            .foregroundStyle(blocked(action) ? .orange : s.availability?.state == "running_external" ? .green : .secondary)
                    }
                    Spacer(minLength: 8)
                    if picking == s.id { ProgressView().controlSize(.small) }
                    else { Text(RelativeTime.string(Date(timeIntervalSince1970: s.updatedAt / 1000))).font(.caption).foregroundStyle(.secondary) }
                }
                .padding(.horizontal, 14).padding(.vertical, 11)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(picking != nil)
            .accessibilityHint(blocked(action) ? "" : "Carries this session on here")

            if confirmMove == s.id, case .moveToSpace(let folder) = action {
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(folder) no longer exists. Codex can carry this session on in this Space's folder instead.")
                        .font(.footnote).foregroundStyle(.secondary)
                    HStack {
                        Button("Carry On Here") { pick(s, inSpaceFolder: true) }.buttonStyle(.borderedProminent)
                        Button("Cancel") { confirmMove = nil }.buttonStyle(.bordered)
                    }
                }
                .padding(.horizontal, 14).padding(.bottom, 11)
            }
            if let e = rowError, e.id == s.id {
                Text(e.text).font(.footnote).foregroundStyle(.red).padding(.horizontal, 14).padding(.bottom, 11)
            }
        }
    }

    private func blocked(_ a: EarlierSession.Action) -> Bool { if case .blocked = a { true } else { false } }

    private func status(_ s: EarlierSession, _ a: EarlierSession.Action) -> String {
        switch a {
        case .blocked(let short, _): return short
        case .moveToSpace: return "Folder gone"
        case .pick: return s.heldText ?? s.detail
        }
    }

    private func tap(_ s: EarlierSession) {
        rowError = nil
        switch s.action {
        case .blocked(_, let reason): rowError = (s.id, reason)
        case .moveToSpace: confirmMove = confirmMove == s.id ? nil : s.id
        case .pick: pick(s)
        }
    }

    private func pick(_ s: EarlierSession, inSpaceFolder: Bool = false) {
        guard picking == nil else { return }
        picking = s.id
        Haptics.tap()
        Task {
            defer { picking = nil }
            do {
                let id = try await ctx.session.importEarlierSession(spaceId: ctx.spaceId, s, inSpaceFolder: inSpaceFolder)
                confirmMove = nil
                open(id)
            } catch {
                rowError = (s.id, error.localizedDescription)
            }
        }
    }

    // MARK: Loading

    private func loadRuns() async {
        guard let list = try? await ctx.session.agentRuns(spaceId: ctx.spaceId) else { return }
        runs = list.sorted { ($0.startedAt ?? 0) > ($1.startedAt ?? 0) }
    }

    private func loadEarlier(reset: Bool) async {
        searchSeq += 1
        let my = searchSeq
        loading = true
        defer { if my == searchSeq { loading = false } }
        do {
            let page = try await ctx.session.earlierSessions(spaceId: ctx.spaceId, query: query.trimmingCharacters(in: .whitespaces),
                                                              offset: reset ? 0 : earlier.count)
            guard my == searchSeq else { return }
            if reset { earlier = page.sessions }
            else {
                let seen = Set(earlier.map(\.id))
                earlier += page.sessions.filter { !seen.contains($0.id) }
            }
            hasMore = page.hasMore
            error = nil
        } catch {
            guard my == searchSeq else { return }
            self.error = "Couldn't list earlier sessions: \(error.localizedDescription)"
        }
    }
}

/// Claude or Codex, as a small mark.
private struct ProviderGlyph: View {
    let provider: String
    var body: some View {
        Image(systemName: provider == "codex" ? "chevron.left.forwardslash.chevron.right" : "sparkle")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(provider == "codex" ? Color.primary : Color.orange)
            .frame(width: 22, height: 22)
            .background(.quaternary, in: .rect(cornerRadius: 6, style: .continuous))
            .accessibilityLabel(provider == "codex" ? "Codex" : "Claude Code")
    }
}
