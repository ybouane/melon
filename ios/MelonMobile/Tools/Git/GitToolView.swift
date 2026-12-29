import SwiftUI
import MelonKit

struct GitToolView: View {
    let ctx: ToolContext
    @State private var model: GitModel
    @State private var showCommit = false
    @State private var showBranches = false

    init(ctx: ToolContext) {
        self.ctx = ctx
        _model = State(initialValue: GitModel(ctx: ctx))
    }

    var body: some View {
        List {
            if let s = model.status {
                Section {
                    Button { showBranches = true } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "arrow.triangle.branch").foregroundStyle(.tint)
                            Text(s.branch ?? L("Detached HEAD")).font(.headline).lineLimit(2).truncationMode(.middle).layoutPriority(1)
                            Spacer()
                            if s.ahead > 0 { Label("\(s.ahead)", systemImage: "arrow.up").labelStyle(.titleAndIcon).font(.caption.monospacedDigit()).fixedSize() }
                            if s.behind > 0 { Label("\(s.behind)", systemImage: "arrow.down").labelStyle(.titleAndIcon).font(.caption.monospacedDigit()).fixedSize() }
                            Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L("Branch {branch}, {ahead} ahead, {behind} behind. Change branch", ["branch": s.branch ?? "detached", "ahead": s.ahead, "behind": s.behind]))
                } footer: {
                    if let up = s.upstream { Text(L("Tracking {up}", ["up": up])) }
                }

                if !model.staged.isEmpty {
                    Section {
                        ForEach(model.staged, id: \.path) { f in
                            fileRow(f, staged: true)
                                .swipeActions(edge: .trailing) {
                                    Button(L("Unstage"), systemImage: "minus.circle") { Task { await model.unstage([f.path]) } }.tint(.orange)
                                }
                        }
                    } header: {
                        AdaptiveStack {
                            Text(L("Staged · {count}", ["count": model.staged.count]))
                            Spacer()
                            Button(L("Unstage All")) { Task { await model.unstage(model.staged.map(\.path)) } }.font(.caption)
                        }
                    }
                }
                Section {
                    if model.unstaged.isEmpty {
                        Text(s.dirty ? L("Everything is staged.") : L("Working tree clean.")).foregroundStyle(.secondary)
                    }
                    ForEach(model.unstaged, id: \.path) { f in
                        fileRow(f, staged: false)
                            .swipeActions(edge: .leading) {
                                Button(L("Stage"), systemImage: "plus.circle") { Task { await model.stage([f.path]) } }.tint(.green)
                            }
                    }
                } header: {
                    AdaptiveStack {
                        Text(L("Changes · {count}", ["count": model.unstaged.count]))
                        Spacer()
                        if !model.unstaged.isEmpty {
                            Button(L("Stage All")) { Task { await model.stage(model.unstaged.map(\.path)) } }.font(.caption)
                        }
                    }
                }
            }
        }
        .overlay {
            if model.loading { ProgressView() }
            else if model.status == nil, let e = model.error {
                StateView(symbol: "arrow.triangle.branch", title: L("No Repository"), message: e, actionTitle: L("Try Again")) { Task { await model.refresh() } }
            }
        }
        .refreshable { Haptics.tap(); await model.refresh() }
        .navigationDestination(for: GitDiffTarget.self) { t in GitDiffView(ctx: ctx, target: t).spacesButtonBesideBack() }
        .toolbar {
            ToolbarItem(placement: .bottomBar) {
                Button {
                    showCommit = true
                } label: {
                    Label(GitModel.commitTitle(model.staged.count), systemImage: "checkmark.circle")
                        .labelStyle(.titleAndIcon)
                }
                .buttonStyle(.glassProminent)
                .disabled(model.staged.isEmpty)
            }
        }
        .sheet(isPresented: $showCommit) { CommitSheet(model: model) }
        .sheet(isPresented: $showBranches) { BranchPicker(model: model) }
        .task { await model.refresh() }
        .task { await model.listen() }
        .alert("Git", isPresented: Binding(get: { model.status != nil && model.error != nil }, set: { if !$0 { model.error = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.error ?? "") }
    }

    private func fileRow(_ f: GitStatus.File, staged: Bool) -> some View {
        NavigationLink(value: GitModel.target(f, staged: staged)) {
            HStack(spacing: 10) {
                StateBadge(state: staged ? f.index : f.worktree)
                VStack(alignment: .leading, spacing: 1) {
                    Text((f.path as NSString).lastPathComponent).lineLimit(1)
                    let dir = (f.path as NSString).deletingLastPathComponent
                    if !dir.isEmpty { Text(dir).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head) }
                }
                Spacer(minLength: 0)
                if model.busyPaths.contains(f.path) { ProgressView().controlSize(.small) }
            }
        }
        .contextMenu {
            if staged {
                Button(L("Unstage"), systemImage: "minus.circle") { Task { await model.unstage([f.path]) } }
            } else {
                Button(L("Stage"), systemImage: "plus.circle") { Task { await model.stage([f.path]) } }
            }
            Button(L("Copy Path"), systemImage: "doc.on.doc") { UIPasteboard.general.string = f.path }
        }
    }
}

/// One-letter status mark with the editor's colors.
private struct StateBadge: View {
    var state: String
    var body: some View {
        let mark = GitMark(state)
        let color: Color = switch mark.tone {
        case .modified: .orange
        case .added: .green
        case .deleted: .red
        case .renamed: .blue
        case .other: .secondary
        }
        Text(mark.letter)
            .font(.caption.monospaced().weight(.bold))
            .foregroundStyle(color)
            .frame(width: 22, height: 22)
            .background(color.opacity(0.14), in: .rect(cornerRadius: 6))
            .accessibilityLabel(state)
    }
}

struct GitDiffView: View {
    let ctx: ToolContext
    let target: GitDiffTarget
    @State private var diffs: [GitFileDiff]?
    @State private var error: String?

    var body: some View {
        Group {
            if let diffs {
                if diffs.isEmpty || diffs.allSatisfy({ $0.hunks.isEmpty }) {
                    ContentUnavailableView(diffs.first?.binary == true ? L("Binary File") : L("No Changes"), systemImage: "doc")
                } else {
                    ScrollView([.vertical, .horizontal]) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(diffs.enumerated()), id: \.offset) { _, d in
                                ForEach(Array(d.hunks.enumerated()), id: \.offset) { _, h in
                                    Text(h.header)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 12).padding(.vertical, 6)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(.blue.opacity(0.08))
                                    DiffLines(lines: h.lines.map { ($0.kind, $0.content) })
                                }
                            }
                        }
                        .padding(.bottom, 20)
                    }
                }
            } else if let error {
                StateView(symbol: "exclamationmark.triangle", title: L("Couldn't Load the Diff"), message: error)
            } else {
                ProgressView()
            }
        }
        .navigationTitle((target.path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func load() async {
        do {
            diffs = try await GitModel.diff(target, ctx: ctx)
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Unified diff lines, monospaced, with +/- colors. Shared by Git and the agent's diffs.
struct DiffLines: View {
    var lines: [(kind: String, content: String)]
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 12

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                let (mark, fg, bg): (String, Color, Color) = switch line.kind {
                case "add", "+": ("+", .green, .green.opacity(0.13))
                case "del", "-": ("-", .red, .red.opacity(0.13))
                default: (" ", .primary, .clear)
                }
                HStack(spacing: 0) {
                    Text(mark).foregroundStyle(fg).frame(width: 16)
                    Text(line.content.isEmpty ? " " : line.content).foregroundStyle(line.kind == "context" ? .primary : fg)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .font(.system(size: size, design: .monospaced))
                .padding(.horizontal, 8)
                .padding(.vertical, 1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(bg)
            }
        }
        .textSelection(.enabled)
        .environment(\.layoutDirection, .leftToRight)
    }
}

private struct CommitSheet: View {
    let model: GitModel
    @Environment(\.dismiss) private var dismiss
    @State private var message = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(L("Commit message"), text: $message, axis: .vertical)
                        .lineLimit(3...8)
                        .focused($focused)
                } footer: {
                    Text(model.stagedSummary)
                }
                Section(L("Staged")) {
                    ForEach(model.staged, id: \.path) { Text($0.path).font(.footnote.monospaced()).lineLimit(1).truncationMode(.head) }
                }
                if let error { Section { Text(error).foregroundStyle(.red) } }
            }
            .navigationTitle(L("Commit"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if busy { ProgressView() } else {
                        Button(L("Commit")) { commit() }.disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .onAppear { focused = true }
        }
        .presentationDetents([.medium, .large])
    }

    private func commit() {
        busy = true; error = nil
        Task {
            do { try await model.commit(message: message.trimmingCharacters(in: .whitespacesAndNewlines)); Haptics.success(); dismiss() }
            catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

private struct BranchPicker: View {
    let model: GitModel
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var busy: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).foregroundStyle(.red) }
                ForEach(model.branches.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }, id: \.name) { b in
                    Button {
                        guard !b.current else { dismiss(); return }
                        busy = b.name
                        Task {
                            do { try await model.checkout(b.name); Haptics.success(); dismiss() }
                            catch { self.error = error.localizedDescription }
                            busy = nil
                        }
                    } label: {
                        HStack {
                            Image(systemName: "arrow.triangle.branch").foregroundStyle(.secondary)
                            VStack(alignment: .leading) {
                                Text(b.name)
                                if let up = b.upstream { Text(up).font(.caption).foregroundStyle(.secondary) }
                            }
                            Spacer()
                            if busy == b.name { ProgressView() } else if b.current { Image(systemName: "checkmark").foregroundStyle(.tint) }
                        }
                    }
                    .disabled(busy != nil)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: L("Branches"))
            .navigationTitle(L("Branches"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } } }
            .task { await model.loadBranches() }
        }
    }
}
