import AppKit
import SwiftUI

/// Melon's Task Manager (Window ▸ Task Manager), as in Chrome and Arc: every process the browser runs and what runs in
/// it (tabs, extensions, workers, the GPU and utility processes), with memory, CPU and network use, refreshed every
/// second, and End Process. The numbers come from Chrome's own task manager in the engine; this is only its window. A
/// tab's row names the Melon tab (and its Space), and double-clicking it brings that tab forward.
@MainActor
final class TaskManagerModel: ObservableObject {
    struct Row: Identifiable, Hashable {
        let id: Int64
        let title: String
        let detail: String
        let kind: String
        let pid: Int
        let cpu: Double?
        let memory: Double?
        let network: Double
        let killable: Bool
        /// The first task of its process: a process's numbers show on this row only (as Chrome does).
        let leadsProcess: Bool
        let tab: UUID?
        // Sort keys (Table needs non-optional comparables).
        var memoryKey: Double { memory ?? -1 }
        var cpuKey: Double { cpu ?? -1 }
    }

    @Published var rows: [Row] = []
    @Published var filter = ""
    private var tabWindows: [UUID: MainWindowController] = [:]

    func start() {
        EngineBridge.shared.engine?.setTaskManagerObserver? { [weak self] tasks in
            Task { @MainActor in self?.apply(tasks) }
        }
    }

    func stop() {
        EngineBridge.shared.engine?.setTaskManagerObserver?(nil)
    }

    private func apply(_ tasks: [[String: Any]]) {
        var out: [Row] = []
        var seenPids = Set<Int>()
        var windows: [UUID: MainWindowController] = [:]
        for t in tasks {
            guard let id = (t["id"] as? NSNumber)?.int64Value else { continue }
            let pid = (t["pid"] as? NSNumber)?.intValue ?? 0
            var title = t["title"] as? String ?? ""
            var detail = ""
            var tab: UUID?
            if let view = t["view"] as? NSView {
                for wc in MainWindowController.all {
                    guard let tid = wc.browser.tabId(hostingEngineView: view), let info = wc.browser.info(tid) else { continue }
                    tab = tid
                    windows[tid] = wc
                    title = info.displayTitle.isEmpty ? title : info.displayTitle
                    detail = wc.model.spaces.first(where: { $0.id == info.spaceId })?.name ?? ""
                    break
                }
            }
            let kind = t["type"] as? String ?? "other"
            out.append(Row(id: id, title: Self.cleanTitle(title, kind: kind, isTab: tab != nil), detail: detail, kind: kind, pid: pid,
                           cpu: (t["cpu"] as? NSNumber)?.doubleValue, memory: (t["memory"] as? NSNumber)?.doubleValue,
                           network: (t["network"] as? NSNumber)?.doubleValue ?? 0,
                           killable: (t["killable"] as? NSNumber)?.boolValue ?? false,
                           leadsProcess: seenPids.insert(pid).inserted, tab: tab))
        }
        tabWindows = windows
        if out != rows { rows = out }
    }

    /// Chrome's titles carry a kind prefix ("Tab: …", "Extension: …"); a Melon tab's row shows its own name instead.
    private static func cleanTitle(_ t: String, kind: String, isTab: Bool) -> String {
        if isTab { return t }
        if kind == "browser" { return "Melon" }
        return t
    }

    var shown: [Row] {
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? rows : rows.filter { $0.title.lowercased().contains(q) || $0.detail.lowercased().contains(q) || String($0.pid).contains(q) }
    }

    func canEnd(_ ids: Set<Int64>) -> Bool { rows.contains { ids.contains($0.id) && $0.killable } }

    func end(_ ids: Set<Int64>) {
        for id in ids where rows.first(where: { $0.id == id })?.killable == true { _ = EngineBridge.shared.engine?.endTask?(id) }
    }

    /// Bring a tab's row forward: its window in front, its Space and tab selected.
    func reveal(_ row: Row) {
        guard let tid = row.tab, let wc = tabWindows[tid] else { return }
        wc.window?.makeKeyAndOrderFront(nil)
        wc.revealTab(tid)
    }
}

struct TaskManagerView: View {
    @ObservedObject var model: TaskManagerModel
    @State private var selection = Set<Int64>()
    @State private var order = [KeyPathComparator(\TaskManagerModel.Row.memoryKey, order: .reverse)]
    @State private var sorted = false

    var body: some View {
        VStack(spacing: 0) {
            Table(rows, selection: $selection, sortOrder: Binding(get: { order }, set: { order = $0; sorted = true })) {
                TableColumn(L10n.t("Task")) { (r: TaskManagerModel.Row) in
                    HStack(spacing: 6) {
                        Image(systemName: Self.symbol(r.kind)).foregroundStyle(.secondary).frame(width: 16)
                        Text(r.title).lineLimit(1)
                        if !r.detail.isEmpty { Text(r.detail).foregroundStyle(.secondary).lineLimit(1) }
                    }
                }
                .width(min: 220, ideal: 340)
                TableColumn(L10n.t("Memory"), value: \.memoryKey) { (r: TaskManagerModel.Row) in
                    Text(r.leadsProcess ? r.memory.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .memory) } ?? "–" : "")
                        .monospacedDigit().frame(maxWidth: .infinity, alignment: .trailing)
                }
                .width(min: 70, ideal: 90)
                TableColumn("CPU", value: \.cpuKey) { (r: TaskManagerModel.Row) in
                    Text(r.leadsProcess ? r.cpu.map { String(format: "%.1f", $0) } ?? "–" : "")
                        .monospacedDigit().frame(maxWidth: .infinity, alignment: .trailing)
                }
                .width(min: 44, ideal: 56)
                TableColumn(L10n.t("Network"), value: \.network) { (r: TaskManagerModel.Row) in
                    Text(r.leadsProcess ? (r.network > 0 ? ByteCountFormatter.string(fromByteCount: Int64(r.network), countStyle: .file) + "/s" : "0") : "")
                        .monospacedDigit().frame(maxWidth: .infinity, alignment: .trailing)
                }
                .width(min: 60, ideal: 80)
                TableColumn(L10n.t("Process ID")) { (r: TaskManagerModel.Row) in
                    Text(r.leadsProcess && r.pid > 0 ? String(r.pid) : "").monospacedDigit().frame(maxWidth: .infinity, alignment: .trailing)
                }
                .width(min: 60, ideal: 76)
            }
            .contextMenu(forSelectionType: Int64.self) { ids in
                if let id = ids.first, let r = model.rows.first(where: { $0.id == id }), r.tab != nil {
                    Button(L10n.t("Show Tab")) { model.reveal(r) }
                }
                Button(L10n.t("End Process")) { model.end(ids) }.disabled(!model.canEnd(ids))
            } primaryAction: { ids in
                if let id = ids.first, let r = model.rows.first(where: { $0.id == id }) { model.reveal(r) }
            }
            Divider()
            HStack {
                TextField(L10n.t("Search"), text: $model.filter).textFieldStyle(.roundedBorder).frame(maxWidth: 220)
                Spacer()
                Text(summary).font(.callout).foregroundStyle(.secondary).monospacedDigit()
                Button(L10n.t("End Process")) { model.end(selection); selection.removeAll() }
                    .disabled(!model.canEnd(selection))
                    .keyboardShortcut(.delete, modifiers: [])
            }
            .padding(10)
        }
        .frame(minWidth: 560, minHeight: 300)
    }

    /// In process order (as Chrome lists them, a process's tasks together) until a column header is clicked.
    private var rows: [TaskManagerModel.Row] { sorted ? model.shown.sorted(using: order) : model.shown }

    private var summary: String {
        let mem = model.rows.filter(\.leadsProcess).compactMap(\.memory).reduce(0, +)
        let cpu = model.rows.filter(\.leadsProcess).compactMap(\.cpu).reduce(0, +)
        let procs = Set(model.rows.map(\.pid)).count
        return L10n.tn(procs, "{count} process · {memory} · {cpu}% CPU", "{count} processes · {memory} · {cpu}% CPU", ["memory": ByteCountFormatter.string(fromByteCount: Int64(mem), countStyle: .memory), "cpu": String(format: "%.0f", cpu)])
    }

    private static func symbol(_ kind: String) -> String {
        switch kind {
        case "browser": return "macwindow"
        case "gpu": return "cpu"
        case "tab": return "globe"
        case "extension": return "puzzlepiece.extension"
        case "worker": return "gearshape.2"
        case "utility", "helper": return "wrench.and.screwdriver"
        default: return "square.stack"
        }
    }
}

/// The one Task Manager window; sampling runs only while it's open.
@MainActor
final class TaskManagerWindow: NSObject, NSWindowDelegate {
    static let shared = TaskManagerWindow()
    private var window: NSWindow?
    private let model = TaskManagerModel()

    func show() {
        if let window {
            window.makeKeyAndOrderFront(nil)
            return
        }
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 440),
                         styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        w.title = L10n.t("Task Manager")
        w.isReleasedWhenClosed = false
        w.contentViewController = NSHostingController(rootView: TaskManagerView(model: model))
        // The hosting controller sizes the window to the view's minimum: open wide enough for every column.
        w.setContentSize(NSSize(width: 820, height: 460))
        w.setFrameAutosaveName("MelonTaskManager")
        if w.frame.origin == .zero { w.center() }
        w.delegate = self
        window = w
        model.start()
        w.makeKeyAndOrderFront(nil)
    }

    /// What it lists (test hooks).
    var debugRows: String { model.rows.map { "\($0.title)[\($0.kind) pid \($0.pid) mem \(Int(($0.memory ?? 0) / 1e6))MB\($0.tab != nil ? " tab" : "")]" }.joined(separator: ", ") }

    func windowWillClose(_ notification: Notification) {
        model.stop()
        window = nil
    }
}
