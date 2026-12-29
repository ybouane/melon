import AppKit
import ScreenCaptureKit
import SwiftUI

/// The bar over every tab while one is being shared.
struct TabShareBar: View {
    let share: TabShare
    let stop: () -> Void
    let shareHere: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "record.circle.fill").foregroundStyle(.red).accessibilityHidden(true)
            Text(share.text).font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.middle)
                .foregroundStyle(Theme.text).frame(maxWidth: 360, alignment: .leading).fixedSize(horizontal: false, vertical: true)
            if !share.shareHere.isEmpty { Button(share.shareHere, action: shareHere).controlSize(.small).fixedSize() }
            Button(share.stop, action: stop).controlSize(.small).fixedSize()
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.raised))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.raisedBorder))
        .environment(\.colorScheme, Theme.isLight ? .light : .dark)
    }
}

/// One thing a page can be shown.
struct DisplaySource: Identifiable {
    enum Kind: String, CaseIterable {
        case tab, window, screen
        var title: String { self == .tab ? t("Tab") : self == .window ? t("Window") : t("Entire Screen") }
    }

    /// Its index in the engine's list: what the answer names.
    let id: Int
    let kind: Kind
    let title: String
    var detail = ""
    var tab: TabInfo?
    var picture: NSImage?
    var inCurrentSpace = false
    var displayId: CGDirectDisplayID = 0
    var windowId: CGWindowID = 0
}

/// getDisplayMedia's picker, as a sheet on the window of the page that asks (the engine has no Browser window to hang
/// Chrome's own on).
@MainActor
final class DisplayPicker {
    static let shared = DisplayPicker()
    private var started = false
    private var showing = false

    func start() {
        guard !started, let engine = EngineBridge.shared.engine else { return }
        started = true
        engine.setDisplayPickerHandler? { [weak self] info, reply in
            // Not inside the engine's call: the sheet runs on the next turn of the run loop.
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return reply(-1) }
                    self.present(info, reply: reply)
                }
            }
        }
    }

    private func present(_ info: [String: Any], reply: @escaping (Int) -> Void) {
        let windows = MainWindowController.all
        guard !showing, let requester = info["view"] as? NSView,
              let owner = windows.first(where: { $0.browser.tabId(showing: requester) != nil }),
              let parent = owner.window else { return reply(-1) }
        let sources = Self.sources(info["sources"] as? [[String: Any]] ?? [], asking: owner, windows: windows)
        showing = true
        var chosen = -1
        var sheet: NSWindow!
        let view = DisplayPickerView(host: info["host"] as? String ?? "", sources: sources) { [weak parent] index in
            chosen = index ?? -1
            parent?.endSheet(sheet)
        }
        sheet = NSWindow(contentViewController: NSHostingController(rootView: view))
        sheet.title = t("Choose what to share")
        parent.makeKeyAndOrderFront(nil)
        parent.beginSheet(sheet) { [weak self] _ in
            self?.showing = false
            reply(chosen)
        }
    }

    private static func sources(_ raw: [[String: Any]], asking: MainWindowController,
                                windows: [MainWindowController]) -> [DisplaySource] {
        raw.enumerated().compactMap { index, item -> DisplaySource? in
            guard let kind = (item["kind"] as? String).flatMap(DisplaySource.Kind.init) else { return nil }
            let title = item["title"] as? String ?? ""
            var source = DisplaySource(id: index, kind: kind, title: title)
            switch kind {
            case .tab:
                guard let view = item["view"] as? NSView else { return nil }
                for window in windows {
                    let browser = window.browser
                    guard let id = browser.tabId(showing: view), let tab = browser.info(id) else { continue }
                    source.tab = tab
                    source.picture = browser.tabThumbnails[id]
                    source.detail = window.model.spaces.first { $0.id == tab.spaceId }?.name ?? ""
                    source.inCurrentSpace = window === asking && tab.spaceId == window.model.activeSpaceId
                }
            case .screen:
                source.displayId = (item["displayId"] as? NSNumber)?.uint32Value ?? 0
            case .window:
                let app = item["app"] as? String ?? ""
                source = DisplaySource(id: index, kind: kind, title: title.isEmpty ? app : title, detail: app)
                source.windowId = (item["windowId"] as? NSNumber)?.uint32Value ?? 0
                source.picture = (item["pid"] as? NSNumber)
                    .flatMap { NSRunningApplication(processIdentifier: $0.int32Value)?.icon }
            }
            return source
        }
        // The current Space's tabs first; the engine's order otherwise.
        .sorted { ($0.inCurrentSpace ? 0 : 1, $0.id) < ($1.inCurrentSpace ? 0 : 1, $1.id) }
    }
}

struct DisplayPickerView: View {
    let host: String
    @State var sources: [DisplaySource]
    /// The chosen source's index, or nil to refuse.
    let done: (Int?) -> Void

    @State private var kind = DisplaySource.Kind.tab
    @State private var query = ""
    /// Nothing is chosen for the user: sharing takes a deliberate pick.
    @State private var selected: Int?

    private var shown: [DisplaySource] {
        sources.filter {
            $0.kind == kind && (query.isEmpty || "\($0.title) \($0.detail)".localizedCaseInsensitiveContains(query))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(host.isEmpty ? t("This page wants to share your screen") : t("{host} wants to share your screen", ["host": host])).font(.system(size: 15, weight: .semibold))
            Text(t("Choose what to share. The page can see it until sharing stops."))
                .font(.system(size: 12)).foregroundStyle(.secondary)
            HStack {
                Picker(t("Kind"), selection: $kind) {
                    ForEach(DisplaySource.Kind.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented).labelsHidden().fixedSize()
                Spacer()
                TextField(t("Search"), text: $query).textFieldStyle(.roundedBorder).frame(width: 180)
            }
            ScrollView {
                if shown.isEmpty {
                    Text(kind == .tab ? t("No other tabs are open and loaded.") : t("Nothing to show."))
                        .font(.system(size: 12)).foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 60)
                }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3), spacing: 10) {
                    ForEach(shown) { tile($0) }
                }
                .padding(2)
            }
            .frame(height: 320)
            if kind != .tab && !CGPreflightScreenCaptureAccess() {
                Text(t("Sharing a window or screen needs Screen Recording permission for Melon. Tabs work without it."))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            HStack {
                Spacer()
                Button(t("Cancel")) { done(nil) }.keyboardShortcut(.cancelAction)
                Button(t("Share")) { done(selected) }.keyboardShortcut(.defaultAction)
                    .disabled(!shown.contains { $0.id == selected })
            }
        }
        .padding(18)
        .frame(width: 620)
        .task { await loadPictures() }
    }

    private func tile(_ source: DisplaySource) -> some View {
        let on = selected == source.id
        return Button { selected = source.id } label: {
            VStack(alignment: .leading, spacing: 5) {
                ZStack {
                    RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.06))
                    if let picture = source.picture {
                        Image(nsImage: picture).resizable().scaledToFit().padding(source.kind == .window && picture.size.width <= 64 ? 30 : 0)
                    } else if let tab = source.tab {
                        TabPickerIcon(tab: tab, size: 28)
                    } else {
                        Image(systemName: source.kind == .screen ? "display" : "macwindow").font(.system(size: 26, weight: .light))
                    }
                }
                .frame(height: 104).clipShape(RoundedRectangle(cornerRadius: 6))
                HStack(spacing: 5) {
                    if let tab = source.tab { TabPickerIcon(tab: tab, size: 14) }
                    Text(source.title).font(.system(size: 12)).lineLimit(1)
                }
                Text(source.detail.isEmpty ? " " : source.detail).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
            }
            .padding(6)
            .background(RoundedRectangle(cornerRadius: 9).fill(on ? Color.accentColor.opacity(0.18) : .clear))
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(on ? Color.accentColor : .clear, lineWidth: 2))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .simultaneousGesture(TapGesture(count: 2).onEnded { done(source.id) })
        .help(source.title)
        .accessibilityLabel("\(source.title) \(source.detail)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    /// Screens and windows as they look now. Only with the permission already given: asking belongs to sharing one.
    private func loadPictures() async {
        guard #available(macOS 14.0, *), CGPreflightScreenCaptureAccess(),
              let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true) else { return }
        for index in sources.indices where sources[index].kind != .tab {
            let source = sources[index]
            let filter: SCContentFilter
            if source.kind == .screen, let display = content.displays.first(where: { $0.displayID == source.displayId }) {
                filter = SCContentFilter(display: display, excludingWindows: [])
            } else if source.kind == .window, let window = content.windows.first(where: { $0.windowID == source.windowId }) {
                filter = SCContentFilter(desktopIndependentWindow: window)
            } else { continue }
            let config = SCStreamConfiguration()
            let size = filter.contentRect.size
            config.width = 400
            config.height = max(1, Int(400 * size.height / max(size.width, 1)))
            if let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) {
                sources[index].picture = NSImage(cgImage: image, size: NSSize(width: config.width, height: config.height))
            }
        }
    }
}
