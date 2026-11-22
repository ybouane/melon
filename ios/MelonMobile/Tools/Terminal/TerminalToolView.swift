import SwiftUI
import MelonKit

/// Keeps a terminal tab attached to its shared PTY. Every (re)attach resets the grid and replays the PTY's bounded
/// scrollback, so a reconnect never duplicates output (MelonKit re-attaches across link drops and reports `.reset`;
/// this loop only covers a stream that ends or fails to open).
///
/// Sizing follows whoever is using the terminal (the Core's `pty.resized`, like tmux's `window-size latest`): the phone
/// sizes the PTY to its screen when it opens it and while it's typed on; when the desktop takes it back, the phone
/// repaints at the desktop's width (drawn smaller, never scrolling sideways) until the phone is typed on again.
@Observable @MainActor
final class TerminalController {
    enum Phase: Equatable { case attaching, live, reconnecting, exited(Int?), failed(String) }

    let ctx: ToolContext
    let grid: TerminalGrid
    private(set) var phase: Phase = .attaching
    private(set) var title: String?
    /// The PTY's size as last attached.
    private(set) var ptySize: (cols: Int, rows: Int) = (80, 24)
    /// Another client sized the PTY since the phone last used it.
    private(set) var foreignSized = false

    @ObservationIgnored weak var surface: TerminalSurfaceView?
    @ObservationIgnored private var stream: TerminalStream?
    @ObservationIgnored private var exited = false
    @ObservationIgnored private var generation = 0
    /// What fits the phone's screen now, and what the phone last asked the PTY for.
    @ObservationIgnored private var desired: (cols: Int, rows: Int)?
    @ObservationIgnored private var requested: (cols: Int, rows: Int)?
    @ObservationIgnored private var refitTask: Task<Void, Never>?
    @ObservationIgnored private var resizeWatch: Task<Void, Never>?

    init(ctx: ToolContext) {
        self.ctx = ctx
        let kit = KitTerminalGrid()
        grid = kit
        // Replies the program asked for (cursor position, device attributes) go back to the PTY. Only for live output:
        // the scrollback replayed on every attach, refit or reconnect is fed with `replay`, which answers nothing (its
        // queries were answered long ago, and a second answer was typed at the prompt as "62;22c").
        kit.emulator.onResponse = { [weak self] reply in
            MainActor.assumeIsolated { self?.stream?.send(reply) }
        }
    }

    var sid: String? { ctx.tab.content.terminalSid }

    /// The attach loop: attach, stream until it ends, back off, reattach. Ends when the task is cancelled or the
    /// process exits.
    func run(fit: @escaping @MainActor () -> (cols: Int, rows: Int)) async {
        var delay: Duration = .milliseconds(500)
        while !Task.isCancelled && !exited {
            generation += 1
            let gen = generation
            do {
                let size = desired ?? fit()
                // Opening it here is using it: the PTY takes the phone's size (the desktop takes its own back when used).
                requested = size
                let s = try await ctx.session.terminal(spaceId: ctx.spaceId, sid: sid, cols: size.cols, rows: size.rows, resize: true)
                guard gen == generation, !Task.isCancelled else { s.close(); return }
                stream = s
                ptySize = (s.cols, s.rows)
                surface?.clearSelection()
                grid.reset(cols: s.cols, rows: s.rows)
                grid.replay(s.scrollback)
                surface?.relayout(scrollToBottom: true)
                surface?.contentChanged()
                phase = .live
                foreignSized = false
                delay = .milliseconds(500)
                watchResizes()
                scheduleRefit()
                // MelonKit re-attaches on its own after a reconnect and says so with `.reset`: start over from the
                // PTY's current scrollback (and size) so nothing is shown twice.
                for await event in s.terminalEvents() {
                    switch event {
                    case .output(let chunk):
                        grid.feed(chunk)
                    case .reset(let scrollback):
                        ptySize = (s.cols, s.rows)
                        surface?.clearSelection()
                        grid.reset(cols: s.cols, rows: s.rows)
                        grid.replay(scrollback)
                        surface?.relayout(scrollToBottom: true)
                        phase = .live
                    case .exited(let code):
                        exited = true
                        phase = .exited(code)
                    }
                    if let t = (grid as? KitTerminalGrid)?.title, !t.isEmpty, t != title { title = t }
                    surface?.contentChanged()
                }
                if stream === s { stream = nil }
            } catch is CancellationError {
                return
            } catch {
                if case .live = phase {} else { phase = .failed(error.localizedDescription) }
            }
            guard !Task.isCancelled, !exited else { break }
            if case .failed = phase {} else { phase = .reconnecting }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(8))
        }
    }


    func send(_ text: String) { stream?.send(text) }

    // MARK: Sizing

    /// The surface's grid at the user's text size changed (rotation, keyboard, pinch).
    func viewWants(cols: Int, rows: Int) {
        desired = (cols, rows)
        if !foreignSized { scheduleRefit() }
    }

    /// The phone is being typed on: if another client had resized the terminal, take it back.
    func userActive() {
        guard foreignSized else { return }
        foreignSized = false
        scheduleRefit(after: .zero)
    }

    private func scheduleRefit(after delay: Duration = .milliseconds(200)) {
        refitTask?.cancel()
        refitTask = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard let self, !Task.isCancelled, self.phase == .live, !self.foreignSized, let s = self.stream, let d = self.desired,
                  d.cols != self.ptySize.cols || d.rows != self.ptySize.rows else { return }
            self.requested = d
            await s.refit(cols: d.cols, rows: d.rows)
        }
    }

    /// Hears another client resize this PTY, and repaints at its size until the phone is used again.
    private func watchResizes() {
        guard resizeWatch == nil else { return }
        let events = ctx.session.events()
        resizeWatch = Task { [weak self] in
            for await e in events where e.name == "pty.resized" {
                guard let self else { return }
                guard let id = e.payload["id"]?.string, id == self.stream?.id,
                      let cols = e.payload["cols"]?.int, let rows = e.payload["rows"]?.int else { continue }
                if let r = self.requested, r.cols == cols, r.rows == rows { continue }   // the phone's own refit
                self.foreignSized = true
                self.refitTask?.cancel()
                await self.stream?.follow()
            }
        }
    }

    func reattach() {
        exited = false
        phase = .reconnecting
        stream?.close()
    }

    func stop() {
        refitTask?.cancel()
        resizeWatch?.cancel()
        resizeWatch = nil
        stream?.close()
        stream = nil
    }
}

struct TerminalToolView: View {
    let ctx: ToolContext
    @State private var controller: TerminalController
    @State private var keyboardShown = false
    @AppStorage("terminal.fontSize") private var storedFontSize: Double = 0
    @AppStorage("terminal.keyboardMode") private var keyboardMode: String = TerminalSurfaceView.KeyboardMode.system.rawValue
    @State private var viewport: CGSize = .zero
    @State private var runToken = 0

    init(ctx: ToolContext) {
        self.ctx = ctx
        _controller = State(initialValue: TerminalController(ctx: ctx))
    }

    /// The user's pinch size, else a size that reads well on a phone.
    private var fontSize: CGFloat { storedFontSize > 0 ? CGFloat(storedFontSize) : 12 }

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            TerminalSurface(controller: controller, fontSize: fontSize, keyboardShown: $keyboardShown,
                            keyboardMode: Binding(get: { TerminalSurfaceView.KeyboardMode(rawValue: keyboardMode) ?? .system },
                                                  set: { keyboardMode = $0.rawValue })) { size in
                storedFontSize = Double(size)
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { viewport = $0 }
            overlay
        }
        .navigationSubtitle(controller.title ?? "")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("Keyboard", selection: $keyboardMode) {
                        Label("Letters Keyboard", systemImage: "keyboard").tag(TerminalSurfaceView.KeyboardMode.system.rawValue)
                        Label("Terminal Keyboard", systemImage: "command.square").tag(TerminalSurfaceView.KeyboardMode.terminal.rawValue)
                    }
                    .pickerStyle(.inline)
                    if keyboardShown {
                        Button("Hide Keyboard", systemImage: "keyboard.chevron.compact.down") { keyboardShown = false }
                    }
                } label: {
                    Image(systemName: keyboardShown ? "keyboard.chevron.compact.down" : "keyboard")
                } primaryAction: {
                    keyboardShown.toggle()
                }
                .accessibilityLabel(keyboardShown ? "Hide keyboard" : "Show keyboard")
                .accessibilityHint("Touch and hold to choose the letters or the terminal keyboard")
            }
        }
        .onChange(of: keyboardShown) { _, shown in if shown { controller.userActive() } }
        .task(id: runToken) {
            await controller.run {
                TerminalSurfaceView.fit(width: viewport.width, height: viewport.height, fontSize: fontSize)
            }
        }
        .onDisappear { controller.stop() }
    }

    @ViewBuilder private var overlay: some View {
        switch controller.phase {
        case .attaching:
            ProgressView("Attaching…")
        case .reconnecting:
            VStack {
                Label("Reconnecting…", systemImage: "arrow.triangle.2.circlepath")
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 14).frame(height: 34)
                    .glassEffect(.regular, in: .capsule)
                Spacer()
            }
            .padding(.top, 6)
        case .exited(let code):
            VStack {
                Spacer()
                HStack(spacing: 12) {
                    Text(code.map { "Process exited (\($0))" } ?? "Process exited").font(.footnote.weight(.medium))
                    Button("Reattach") { controller.reattach(); runToken += 1 }.buttonStyle(.glass)
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .glassEffect(.regular, in: .capsule)
                .padding(.bottom, 24)
            }
        case .failed(let why):
            StateView(symbol: "apple.terminal", title: "Can't Attach", message: why, actionTitle: "Try Again") { controller.reattach(); runToken += 1 }
                .background(Color(uiColor: .systemBackground))
        case .live:
            if controller.foreignSized {
                // The desktop is using it at its own width: a tap gives it back the phone's.
                VStack {
                    Button { controller.userActive() } label: {
                        Label("Sized for \(ctx.computer) · Fit to Phone", systemImage: "arrow.down.right.and.arrow.up.left")
                            .font(.footnote.weight(.medium))
                            .padding(.horizontal, 14).frame(height: 34)
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    Spacer()
                }
                .padding(.top, 6)
            }
        }
    }
}

/// Bridges the UIKit terminal surface into SwiftUI.
private struct TerminalSurface: UIViewRepresentable {
    let controller: TerminalController
    var fontSize: CGFloat
    @Binding var keyboardShown: Bool
    @Binding var keyboardMode: TerminalSurfaceView.KeyboardMode
    var fontSizeChanged: (CGFloat) -> Void

    func makeUIView(context: Context) -> TerminalSurfaceView {
        let v = TerminalSurfaceView()
        v.grid = controller.grid
        v.preferredFontSize = fontSize
        v.keyboardMode = keyboardMode
        v.send = { [weak controller] in controller?.send($0) }
        v.onUserInput = { [weak controller] in controller?.userActive() }
        v.onDesiredSize = { [weak controller] cols, rows in controller?.viewWants(cols: cols, rows: rows) }
        v.onFontSizeChange = fontSizeChanged
        let shown = $keyboardShown
        v.onFocusChange = { focused in if shown.wrappedValue != focused { shown.wrappedValue = focused } }
        let mode = $keyboardMode
        v.onKeyboardModeChange = { m in if mode.wrappedValue != m { mode.wrappedValue = m } }
        controller.surface = v
        return v
    }

    func updateUIView(_ v: TerminalSurfaceView, context: Context) {
        if abs(v.preferredFontSize - fontSize) > 0.01 { v.preferredFontSize = fontSize }
        if v.keyboardMode != keyboardMode { v.keyboardMode = keyboardMode }
        if keyboardShown != v.isFirstResponder {
            DispatchQueue.main.async {
                if keyboardShown { _ = v.becomeFirstResponder() } else { _ = v.resignFirstResponder() }
            }
        }
    }
}
