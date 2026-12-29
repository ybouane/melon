import SwiftUI
import MelonKit

/// The start screen's way back into a session, as on the desktop: this Space's recent Melon sessions, and the Claude
/// Code / Codex sessions started outside Melon in this Space's folder (searchable, paged by the Core). Picking either
/// opens it in this tab.
struct AgentResumeSections: View {
    let ctx: ToolContext
    @State private var model: AgentResumeModel

    /// `loaded` is told once both lists have loaded: whether there's anything to carry on.
    init(ctx: ToolContext, open: @escaping (String) -> Void, loaded: @escaping (Bool) -> Void = { _ in }) {
        self.ctx = ctx
        let model = AgentResumeModel(ctx: ctx)
        model.open = open
        model.loaded = loaded
        _model = State(initialValue: model)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if !model.runs.isEmpty { recent }
            if model.loading || !model.earlier.isEmpty || !model.query.isEmpty || model.error != nil { earlierSection }
        }
        .task { await model.start() }
        .onChange(of: model.query) { Task { await model.queryChanged() } }
    }

    // MARK: Recent (Melon sessions in this Space)

    private var recent: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L("Recent")).font(.headline)
            VStack(spacing: 0) {
                ForEach(Array(model.runs.prefix(6).enumerated()), id: \.element.id) { i, r in
                    if i > 0 { Divider().padding(.leading, 44) }
                    Button { Haptics.tap(); model.open(r.id) } label: {
                        HStack(spacing: 10) {
                            ProviderGlyph(provider: r.adapter)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.title?.isEmpty == false ? r.title! : L("Untitled session")).lineLimit(1).foregroundStyle(.primary)
                                Text(AgentResumeModel.runDetail(r)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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

    // MARK: Earlier sessions (started outside Melon)

    private var earlierSection: some View {
        @Bindable var model = model
        return VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(L("Earlier Sessions")).font(.headline)
                Text(L("Claude Code and Codex sessions from this folder on {computer}. Pick one to carry it on here.", ["computer": ctx.computer]))
                    .font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField(L("Search sessions"), text: $model.query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                if !model.query.isEmpty {
                    Button { model.query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L("Clear search"))
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .glassEffect(.regular, in: .capsule)

            VStack(spacing: 0) {
                ForEach(Array(model.earlier.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Divider().padding(.leading, 44) }
                    earlierRow(s)
                }
                if model.loading && model.earlier.isEmpty {
                    HStack { ProgressView(); Text(L("Looking for sessions…")).foregroundStyle(.secondary) }
                        .font(.subheadline).padding(14).frame(maxWidth: .infinity, alignment: .leading)
                } else if model.earlier.isEmpty, model.error == nil {
                    Text(model.query.isEmpty ? L("No earlier sessions in this folder.") : L("No session matches \u{201C}{query}\u{201D}.", ["query": model.query]))
                        .font(.subheadline).foregroundStyle(.secondary).padding(14).frame(maxWidth: .infinity, alignment: .leading)
                }
                if model.hasMore {
                    Divider()
                    Button { Task { await model.loadEarlier(reset: false) } } label: {
                        HStack { if model.loading { ProgressView().controlSize(.small) }; Text(L("Show More")) }
                            .frame(maxWidth: .infinity).padding(12)
                    }
                    .disabled(model.loading)
                }
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
            if let error = model.error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
        }
    }

    @ViewBuilder private func earlierRow(_ s: EarlierSession) -> some View {
        let action = s.action
        VStack(alignment: .leading, spacing: 8) {
            Button { model.tap(s) } label: {
                HStack(spacing: 10) {
                    ProviderGlyph(provider: s.provider)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(s.title).lineLimit(2).foregroundStyle(AgentResumeModel.blocked(action) ? .secondary : .primary)
                        if let f = s.otherFolder {
                            Label(f, systemImage: "folder").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Text(AgentResumeModel.status(s, action)).font(.caption).lineLimit(1)
                            .foregroundStyle(AgentResumeModel.blocked(action) ? .orange : s.availability?.state == "running_external" ? .green : .secondary)
                    }
                    Spacer(minLength: 8)
                    if model.picking == s.id { ProgressView().controlSize(.small) }
                    else { Text(RelativeTime.string(Date(timeIntervalSince1970: s.updatedAt / 1000))).font(.caption).foregroundStyle(.secondary) }
                }
                .padding(.horizontal, 14).padding(.vertical, 11)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(model.picking != nil)
            .accessibilityHint(AgentResumeModel.blocked(action) ? "" : L("Carries this session on here"))

            if model.confirmMove == s.id, case .moveToSpace(let folder) = action {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("{folder} no longer exists. Codex can carry this session on in this Space's folder instead.", ["folder": folder]))
                        .font(.footnote).foregroundStyle(.secondary)
                    HStack {
                        Button(L("Carry On Here")) { model.pick(s, inSpaceFolder: true) }.buttonStyle(.borderedProminent)
                        Button(L("Cancel")) { model.confirmMove = nil }.buttonStyle(.bordered)
                    }
                }
                .padding(.horizontal, 14).padding(.bottom, 11)
            }
            if let e = model.rowError, e.id == s.id {
                Text(e.text).font(.footnote).foregroundStyle(.red).padding(.horizontal, 14).padding(.bottom, 11)
            }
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
            .accessibilityLabel(agentProviderName(provider))
    }
}
