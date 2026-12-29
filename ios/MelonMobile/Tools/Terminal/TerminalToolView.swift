import SwiftUI
import MelonKit

struct TerminalToolView: View {
    let ctx: ToolContext
    @State private var controller: TerminalController
    @State private var keyboardShown = false
    @AppStorage(TerminalMetrics.fontSizeKey) private var storedFontSize: Double = 0
    @AppStorage(TerminalMetrics.keyboardModeKey) private var keyboardMode: String = TerminalSurfaceView.KeyboardMode.system.rawValue
    @AppStorage(TerminalKeyboardModel.capsActionKey) private var capsAction: String = "caps"
    @State private var viewport: CGSize = .zero
    @State private var runToken = 0

    init(ctx: ToolContext) {
        self.ctx = ctx
        _controller = State(initialValue: TerminalController(ctx: ctx))
    }

    private let keyboardWatcher = KeyboardWatcher.shared

    /// Room for the key row when it is up on its own (hardware keyboard, iPad).
    private var accessoryLift: CGFloat {
        guard UIDevice.current.userInterfaceIdiom == .pad, keyboardShown, keyboardWatcher.height < 1,
              (TerminalSurfaceView.KeyboardMode(rawValue: keyboardMode) ?? .system) == .system else { return 0 }
        return 54
    }

    /// The user's pinch size, else a size that reads well on a phone.
    private var fontSize: CGFloat { storedFontSize > 0 ? CGFloat(storedFontSize) : CGFloat(TerminalMetrics.defaultFontSize) }

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            TerminalSurface(controller: controller, fontSize: fontSize, keyboardShown: $keyboardShown,
                            keyboardMode: Binding(get: { TerminalSurfaceView.KeyboardMode(rawValue: keyboardMode) ?? .system },
                                                  set: { keyboardMode = $0.rawValue })) { size in
                storedFontSize = Double(size)
            }
            .environment(\.layoutDirection, .leftToRight)
            .ignoresSafeArea(.container, edges: .bottom)
            // With a hardware keyboard the key row floats above the bottom edge without a keyboard frame to lift for, so
            // the last lines would sit under it.
            .padding(.bottom, accessoryLift)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { viewport = $0 }
            overlay
        }
        .navigationSubtitle(controller.title ?? "")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker(L("Keyboard"), selection: $keyboardMode) {
                        Label(L("Letters Keyboard"), systemImage: "keyboard").tag(TerminalSurfaceView.KeyboardMode.system.rawValue)
                        Label(L("Terminal Keyboard"), systemImage: "command.square").tag(TerminalSurfaceView.KeyboardMode.terminal.rawValue)
                    }
                    .pickerStyle(.inline)
                    Picker(L("Caps Lock Key"), selection: $capsAction) {
                        Text(L("Caps Lock")).tag("caps")
                        Text(L("Control")).tag("ctrl")
                        Text(L("Escape")).tag("esc")
                    }
                    if keyboardShown {
                        Button(L("Hide Keyboard"), systemImage: "keyboard.chevron.compact.down") { keyboardShown = false }
                    }
                } label: {
                    Image(systemName: keyboardShown ? "keyboard.chevron.compact.down" : "keyboard")
                } primaryAction: {
                    keyboardShown.toggle()
                }
                .accessibilityLabel(keyboardShown ? L("Hide keyboard") : L("Show keyboard"))
                .accessibilityHint(L("Touch and hold to choose the letters or the terminal keyboard"))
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
            ProgressView(L(L("Attaching…")))
        case .reconnecting:
            VStack {
                Label(L(L("Reconnecting…")), systemImage: "arrow.triangle.2.circlepath")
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
                    Text(code.map { L("Process exited ({value})", ["value": $0]) } ?? L("Process exited")).font(.footnote.weight(.medium))
                    Button(L("Reattach")) { controller.reattach(); runToken += 1 }.buttonStyle(.glass)
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .glassEffect(.regular, in: .capsule)
                .padding(.bottom, 24)
            }
        case .failed(let why):
            StateView(symbol: "apple.terminal", title: L("Can't Attach"), message: why, actionTitle: L("Try Again")) { controller.reattach(); runToken += 1 }
                .background(Color(uiColor: .systemBackground))
        case .live:
            if controller.foreignSized {
                // The desktop is using it at its own width: a tap gives it back the phone's.
                VStack {
                    Button { controller.userActive() } label: {
                        Label(L("Sized for {computer} · Fit to Phone", ["computer": ctx.computer]), systemImage: "arrow.down.right.and.arrow.up.left")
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
