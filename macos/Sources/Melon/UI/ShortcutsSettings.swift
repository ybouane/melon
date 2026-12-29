import AppKit
import SwiftUI

/// Settings ▸ Shortcuts, after Arc's: search by name or by keys, click a shortcut to record a new one, right-click to
/// reset or remove it, and pick per shortcut who wins when a website uses the same keys. Customized shortcuts are
/// listed first; a red mark flags two commands on the same keys, and clicking it lists both.
struct ShortcutsPane: View {
    @ObservedObject private var shortcuts = Shortcuts.shared
    @State private var query = ""
    @StateObject private var recorder = ShortcutRecorder()

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 10) {
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass").font(.system(size: 11.5)).foregroundStyle(DialogTheme.label)
                    TextField(L10n.t("Search by name or keys (⌘N, cmd shift t)"), text: $query)
                        .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(DialogTheme.text)
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(DialogTheme.label) }
                            .buttonStyle(.plain).accessibilityLabel(L10n.t("Clear search"))
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.black.opacity(0.25)))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(DialogTheme.stroke))
                Button(L10n.t("Reset All")) { shortcuts.resetAll() }.buttonStyle(SoftButton(prominent: false))
            }
            ForEach(sections, id: \.title) { section in
                DialogSection(title: section.title, footer: section.footer) {
                    DialogCard {
                        ForEach(section.commands) { c in row(c) }
                    }
                }
            }
            if sections.isEmpty {
                Text(L10n.t("No shortcut matches “{query}”.", ["query": query])).font(.system(size: 12)).foregroundStyle(DialogTheme.label)
            }
        }
        .onDisappear { recorder.stop() }
    }

    private struct Section { let title: String; let footer: String?; let commands: [ShortcutCommand] }

    private var sections: [Section] {
        let matching = shortcuts.commands.filter(matches)
        var out: [Section] = []
        let custom = matching.filter { shortcuts.isCustomized($0.id) }
        if !custom.isEmpty { out.append(Section(title: L10n.t("Customized"), footer: nil, commands: custom)) }
        var groups: [String] = []
        for c in matching where !groups.contains(c.group) { groups.append(c.group) }
        for g in groups {
            let list = matching.filter { $0.group == g && !shortcuts.isCustomized($0.id) }
            if !list.isEmpty { out.append(Section(title: g, footer: nil, commands: list)) }
        }
        if let last = out.indices.last {
            out[last] = Section(title: out[last].title,
                                footer: L10n.t("When a page uses the same keys: Prefer Melon always runs Melon's shortcut, Prefer Websites lets the page have the keys (Melon's runs only if the page ignores them), and Use Both gives the page one press and Melon a quick second press. Copy, paste, undo and select all always go to what you're typing in."),
                                commands: out[last].commands)
        }
        return out
    }

    private func matches(_ c: ShortcutCommand) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return true }
        if c.title.lowercased().contains(q) || c.group.lowercased().contains(q) { return true }
        guard let combo = shortcuts.combo(for: c.id) else { return false }
        return Self.normalizedKeys(q) == Self.normalizedKeys(combo.display.lowercased())
    }

    /// "cmd shift t", "⇧⌘T" and "shift+cmd+t" all become the same set of keys.
    private static func normalizedKeys(_ s: String) -> Set<String> {
        var t = s
        for (word, sym) in [("command", "⌘"), ("cmd", "⌘"), ("shift", "⇧"), ("option", "⌥"), ("opt", "⌥"), ("alt", "⌥"),
                            ("control", "⌃"), ("ctrl", "⌃")] {
            t = t.replacingOccurrences(of: word, with: sym)
        }
        var keys = Set<String>()
        var rest = ""
        for ch in t where ch != " " && ch != "+" {
            if "⌘⇧⌥⌃".contains(ch) { keys.insert(String(ch)) } else { rest.append(ch) }
        }
        if !rest.isEmpty { keys.insert(rest) }
        return keys
    }

    @ViewBuilder private func row(_ c: ShortcutCommand) -> some View {
        let combo = shortcuts.combo(for: c.id)
        let conflicts = shortcuts.conflicts(for: c.id)
        HStack(spacing: 10) {
            Text(c.title).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let other = conflicts.first {
                Button { query = combo?.display ?? "" } label: {
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Color(hex: 0xFF6B6B))
                }
                .buttonStyle(.plain)
                .help(L10n.t("Also used by “{title}”. Click to see both.", ["title": other.title]))
                .accessibilityLabel(L10n.t("Conflicts with {title}", ["title": other.title]))
            }
            recordButton(c, combo)
            DialogMenu(title: shortcuts.priority(for: c.id).title) {
                ForEach(WebPriority.allCases) { p in
                    Button { shortcuts.setPriority(p, for: c.id) } label: {
                        if p == shortcuts.priority(for: c.id) { Label(p.title, systemImage: "checkmark") } else { Text(p.title) }
                    }
                    .help(p.detail)
                }
            }
            .frame(width: 150, alignment: .trailing)
            .disabled(combo == nil)
            .opacity(combo == nil ? 0.4 : 1)
            .accessibilityLabel(L10n.t("When a website uses these keys"))
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .contentShape(Rectangle())
        .contextMenu {
            Button(L10n.t("Reset Shortcut to Default")) { shortcuts.reset(c.id) }.disabled(!shortcuts.isCustomized(c.id))
            Button(L10n.t("Remove Shortcut")) { shortcuts.remove(c.id) }.disabled(combo == nil)
            if !conflicts.isEmpty {
                Button(L10n.t("Remove Conflicting Shortcut")) { for o in conflicts { shortcuts.remove(o.id) } }
            }
        }
    }

    private func recordButton(_ c: ShortcutCommand, _ combo: KeyCombo?) -> some View {
        let recording = recorder.recordingId == c.id
        return Button {
            if recording { recorder.stop() } else { recorder.start(c.id) }
        } label: {
            Text(recording ? L10n.t("Type shortcut…") : (combo?.display ?? "– – –"))
                .font(.system(size: 12, weight: .medium, design: recording ? .default : .rounded))
                .foregroundStyle(recording ? Color.black.opacity(0.85) : (combo == nil ? DialogTheme.label : DialogTheme.text))
                .frame(minWidth: 96).padding(.horizontal, 8).padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(recording ? DialogTheme.accent : DialogTheme.cardHi))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(DialogTheme.stroke))
        }
        .buttonStyle(.plain)
        .help(recording ? L10n.t("Press the new keys. Esc cancels, Delete removes the shortcut.") : L10n.t("Click to record a new shortcut"))
        .accessibilityLabel(L10n.t("{title} shortcut: {display}", ["title": c.title, "display": combo?.display ?? L10n.t("none")]))
        .accessibilityHint(L10n.t("Activate, then press the new keys"))
    }
}

/// Records the next key combination for one command. Esc cancels; Delete with no modifiers removes the shortcut;
/// plain keys (no ⌘, ⌃ or ⌥) are refused with a beep, so typing is never taken over.
@MainActor
final class ShortcutRecorder: ObservableObject {
    @Published private(set) var recordingId: String?
    private var monitor: Any?

    func start(_ id: String) {
        stop()
        recordingId = id
        Shortcuts.shared.isRecording = true
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            guard let self, let id = self.recordingId else { return e }
            let mods = e.modifierFlags.intersection(KeyCombo.relevant)
            if e.keyCode == 53 { self.stop(); return nil }                       // Esc
            if mods.isEmpty, e.keyCode == 51 || e.keyCode == 117 {               // Delete
                Shortcuts.shared.remove(id); self.stop(); return nil
            }
            guard let combo = KeyCombo(event: e), combo.isAssignable else { NSSound.beep(); return nil }
            Shortcuts.shared.setCombo(combo, for: id)
            A11y.announce(L10n.t("Shortcut set to {display}", ["display": combo.display]))
            self.stop()
            return nil
        }
    }

    func stop() {
        if let m = monitor { NSEvent.removeMonitor(m) }
        monitor = nil
        recordingId = nil
        Shortcuts.shared.isRecording = false
    }
}
