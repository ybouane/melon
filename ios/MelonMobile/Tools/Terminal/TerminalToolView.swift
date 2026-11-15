import SwiftUI
import MelonKit

/// Keeps a terminal tab attached to its shared PTY. Every (re)attach resets the grid and replays the PTY's bounded
/// scrollback, so a reconnect never duplicates output (MelonKit re-attaches across link drops and reports `.reset`;
/// this loop only covers a stream that ends or fails to open). Desktop terminals attach with `resize: false` so the desktop's
/// size is untouched; the phone renders the PTY's own columns (scaled to fit, else horizontally scrollable).
@Observable @MainActor
final class TerminalController {
    enum Phase: Equatable { case attaching, live, reconnecting, exited(Int?), failed(String) }

    let ctx: ToolContext
    let grid: TerminalGrid
    private(set) var phase: Phase = .attaching
    private(set) var title: String?
    /// The PTY's size as last attached.
    private(set) var ptySize: (cols: Int, rows: Int) = (80, 24)

    @ObservationIgnored weak var surface: TerminalSurfaceView?
    @ObservationIgnored private var stream: TerminalStream?
    @ObservationIgnored private var exited = false
    @ObservationIgnored private var generation = 0

    init(ctx: ToolContext) {
        self.ctx = ctx
        let kit = KitTerminalGrid()
        grid = kit
        // Replies the program asked for (cursor position, device attributes) go back to the PTY.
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
                let size = fit()
                // Only a terminal the phone created may set the PTY size.
                let s = try await ctx.session.terminal(spaceId: ctx.spaceId, sid: sid, cols: size.cols, rows: size.rows, resize: sid == nil)
                guard gen == generation, !Task.isCancelled else { s.close(); return }
                stream = s
                ptySize = (s.cols, s.rows)
                grid.reset(cols: s.cols, rows: s.rows)
                grid.feed(s.scrollback)
                surface?.relayout(scrollToBottom: true)
                surface?.contentChanged()
                phase = .live
                delay = .milliseconds(500)
                // MelonKit re-attaches on its own after a reconnect and says so with `.reset`: start over from the
                // PTY's current scrollback (and size) so nothing is shown twice.
                for await event in s.terminalEvents() {
                    switch event {
                    case .output(let chunk):
                        grid.feed(chunk)
                    case .reset(let scrollback):
                        ptySize = (s.cols, s.rows)
                        grid.reset(cols: s.cols, rows: s.rows)
                        grid.feed(scrollback)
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

    func reattach() {
        exited = false
        phase = .reconnecting
        stream?.close()
    }

    func stop() {
        stream?.close()
        stream = nil
    }
}

struct TerminalToolView: View {
    let ctx: ToolContext
    @State private var controller: TerminalController
    @State private var keyboardShown = false
    @AppStorage("terminal.fontSize") private var storedFontSize: Double = 0
    @State private var viewport: CGSize = .zero
    @State private var runToken = 0

    init(ctx: ToolContext) {
        self.ctx = ctx
        _controller = State(initialValue: TerminalController(ctx: ctx))
    }

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            TerminalSurface(controller: controller, fontSize: fontSize, keyboardShown: $keyboardShown) { size in
                storedFontSize = Double(size)
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { viewport = $0 }
            overlay
        }
        .navigationSubtitle(controller.title ?? "")
        .toolbar {
            ToolbarItemGroup(placement: .topBarLeading) {
                Button {
                    keyboardShown.toggle()
                } label: {
                    Image(systemName: keyboardShown ? "keyboard.chevron.compact.down" : "keyboard")
                }
                .accessibilityLabel(keyboardShown ? "Hide keyboard" : "Show keyboard")
            }
        }
        .task(id: runToken) {
            await controller.run {
                TerminalSurfaceView.fit(width: viewport.width, height: viewport.height, fontSize: fontSize)
            }
        }
        .onDisappear { controller.stop() }
    }

    /// The user's pinch size, else the size that fits the PTY's columns to the screen.
    private var fontSize: CGFloat {
        if storedFontSize > 0 { return CGFloat(storedFontSize) }
        guard viewport.width > 0 else { return 12 }
        return TerminalSurfaceView.fontSize(fitting: controller.ptySize.cols, width: viewport.width)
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
            EmptyView()
        }
    }
}

/// Bridges the UIKit terminal surface into SwiftUI.
private struct TerminalSurface: UIViewRepresentable {
    let controller: TerminalController
    var fontSize: CGFloat
    @Binding var keyboardShown: Bool
    var fontSizeChanged: (CGFloat) -> Void

    func makeUIView(context: Context) -> TerminalSurfaceView {
        let v = TerminalSurfaceView()
        v.grid = controller.grid
        v.fontSize = fontSize
        v.send = { [weak controller] in controller?.send($0) }
        v.onFontSizeChange = fontSizeChanged
        let shown = $keyboardShown
        v.onFocusChange = { focused in if shown.wrappedValue != focused { shown.wrappedValue = focused } }
        controller.surface = v
        return v
    }

    func updateUIView(_ v: TerminalSurfaceView, context: Context) {
        if abs(v.fontSize - fontSize) > 0.01 { v.fontSize = fontSize }
        if keyboardShown != v.isFirstResponder {
            DispatchQueue.main.async {
                if keyboardShown { _ = v.becomeFirstResponder() } else { _ = v.resignFirstResponder() }
            }
        }
    }
}
