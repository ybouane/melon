import AppKit
import SwiftUI

// Approval prompts for Melon Remote (docs/REMOTE-PROTOCOL.md §6, §8): a new device asking to pair with this Mac
// (`pairing.request`), and another device of the account asking to open a synced Space this Mac owns (Melon Cloud
// `grant-request`). Nothing is ever granted without the person's explicit approval. The prompts are notification-style
// floating cards in the top-right corner of the screen: they don't block the window, stack when several arrive, and
// close by themselves when the request is answered elsewhere or expires.

/// The floating cards, keyed by request id.
@MainActor
enum ApprovalPanels {
    private static var panels: [String: ChooserPanel] = [:]
    private static var order: [String] = []
    private static var closed: [String: () -> Void] = [:]
    static let width: CGFloat = 380

    static func isShowing(_ id: String) -> Bool { panels[id] != nil }

    /// `onClose`: the person closed the card without deciding (Esc / ✕); the request stays pending.
    static func show(id: String, _ content: some View, onClose: @escaping () -> Void = {}) {
        guard panels[id] == nil else { return }
        let root = content.frame(width: width).fixedSize(horizontal: false, vertical: true)
            .environment(\.colorScheme, .dark)
        let hosting = NSHostingView(rootView: AnyView(root))
        let size = hosting.fittingSize
        hosting.frame = NSRect(origin: .zero, size: NSSize(width: width, height: max(size.height, 120)))
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        // Non-activating so it can show over another app's full-screen window (and on any desktop) without pulling Melon
        // forward; above floating windows, since an approval is time-limited.
        let p = ChooserPanel(contentRect: hosting.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .modalPanel
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.appearance = NSAppearance(named: .darkAqua)
        p.isReleasedWhenClosed = false
        p.contentView = hosting
        p.onCancel = { dismiss(id: id, byUser: true) }
        panels[id] = p
        order.append(id)
        closed[id] = onClose
        layout()
        p.alphaValue = 0
        p.orderFrontRegardless()
        p.makeKey()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = A11y.reduceMotion ? 0 : 0.2
            p.animator().alphaValue = 1
        }
        NSApp.requestUserAttention(.informationalRequest)
    }

    /// Close a card. `byUser` = the person dismissed it without answering.
    static func dismiss(id: String, byUser: Bool = false) {
        guard let p = panels.removeValue(forKey: id) else { return }
        order.removeAll { $0 == id }
        let cb = closed.removeValue(forKey: id)
        p.orderOut(nil)
        layout()
        if byUser { cb?() }
    }

    /// Stack the cards down from the top-right corner of the screen with the main window (notification placement).
    private static func layout() {
        let screen = (NSApp.mainWindow ?? NSApp.keyWindow)?.screen ?? NSScreen.main
        guard let vf = screen?.visibleFrame else { return }
        var top = vf.maxY - 12
        for id in order {
            guard let p = panels[id] else { continue }
            let f = p.frame
            p.setFrameOrigin(NSPoint(x: vf.maxX - f.width - 12, y: top - f.height))
            top -= f.height + 10
        }
    }
}

// MARK: - The card

/// One approval card: icon, title, detail, a body, and Decline / Approve. Actions run async; a failure stays on the card.
struct ApprovalCard<Content: View>: View {
    let icon: String
    let title: String
    let subtitle: String
    let approveTitle: String
    let approve: () async throws -> Void
    let decline: () async throws -> Void
    let close: () -> Void
    /// Return approves. Off where approving needs a deliberate click (handing out the account's sync key).
    var approveOnReturn = true
    var declineTitle = t("Decline")
    var declineDestructive = true
    @ViewBuilder var content: Content
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: icon).font(.system(size: 15, weight: .medium)).foregroundStyle(DialogTheme.accent)
                    .frame(width: 32, height: 32)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.white.opacity(0.07)))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(DialogTheme.text)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(subtitle).font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Button(action: close) {
                    Image(systemName: "xmark").font(.system(size: 9.5, weight: .bold)).foregroundStyle(DialogTheme.label)
                        .frame(width: 20, height: 20).background(Circle().fill(Color.white.opacity(0.06)))
                }
                .buttonStyle(.plain).help(t("Decide later"))
            }
            content
            if let error {
                Text(error).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFF8A80)).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                Button(declineTitle) { act(decline) }.buttonStyle(SoftButton(prominent: false, destructive: declineDestructive))
                Button(approveTitle) { act(approve) }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                    .keyboardShortcut(approveOnReturn ? .defaultAction : nil)
            }
            .disabled(busy)
        }
        .padding(16)
        .dialogSurface()
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(DialogTheme.stroke))
    }

    private func act(_ f: @escaping () async throws -> Void) {
        busy = true; error = nil
        Task {
            do { try await f() } catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

/// The short comparison phrase, set large.
struct WordsBox: View {
    let words: String
    let caption: String
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(words).font(.system(size: 17, weight: .semibold, design: .monospaced)).foregroundStyle(DialogTheme.text)
                .textSelection(.enabled)
            Text(caption).font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(DialogTheme.stroke))
    }
}

// MARK: - Pairing requests (this Mac as a Melon Server)

@MainActor
enum PairingApprovals {
    private static let client = MelonClient()
    private static var expiry: [String: DispatchWorkItem] = [:]
    /// Requests the person closed without answering: not shown again (they stay in Connections → This computer).
    private static var deferred = Set<String>()

    /// A `pairing.request` event (or one found pending at launch).
    static func present(_ r: PairingRequestInfo) {
        let remaining = r.expiresAt / 1000 - Date().timeIntervalSince1970
        guard remaining > 1, !deferred.contains(r.requestId), !ApprovalPanels.isShowing(r.requestId) else { return }
        let id = r.requestId
        let view = PairingApprovalView(request: r,
                                       approve: { scopes in
                                           _ = try await client.callRaw("pairing.approve", params: ["requestId": id, "scopes": scopes])
                                           resolved(id)
                                           RemoteAccessPrep.offer(.deviceApproved)
                                       },
                                       decline: {
                                           _ = try await client.callRaw("pairing.deny", params: ["requestId": id])
                                           resolved(id)
                                       },
                                       close: { ApprovalPanels.dismiss(id: id, byUser: true) })
        ApprovalPanels.show(id: id, view) { deferred.insert(id) }
        let work = DispatchWorkItem { resolved(id) }
        expiry[id] = work
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
        NotificationCenter.default.post(name: .melonPairingChanged, object: nil)
    }

    /// Answered (here or on another device), denied, or expired: close its card.
    static func resolved(_ requestId: String) {
        expiry.removeValue(forKey: requestId)?.cancel()
        ApprovalPanels.dismiss(id: requestId)
        NotificationCenter.default.post(name: .melonPairingChanged, object: nil)
    }

    /// Requests that arrived while no window listened (or before launch).
    static func showPending() async {
        guard let list = await client.tryCall("pairing.pending", as: [PairingRequestInfo].self) else { return }
        for r in list { present(r) }
    }
}

struct PairingApprovalView: View {
    let request: PairingRequestInfo
    let approve: ([String]) async throws -> Void
    let decline: () async throws -> Void
    let close: () -> Void
    @State private var terminal = true
    @State private var agents = true

    var body: some View {
        ApprovalCard(icon: DeviceIcon.symbol(request.platform),
                     title: t("{name} wants to use this Mac", ["name": request.name]),
                     subtitle: t("{platformName} · a new device pairing with Melon Server here", ["platformName": DeviceIcon.platformName(request.platform)]),
                     approveTitle: t("Approve"),
                     approve: { try await approve(PairingScopes.narrow(request.scopes, terminal: terminal, agents: agents)) },
                     decline: decline, close: close) {
            VStack(alignment: .leading, spacing: 10) {
                WordsBox(words: request.words, caption: t("Approve only if {name} shows these same words. If you didn't just try to pair a device, decline.", ["name": request.name]))
                if request.scopes.contains("pty") || request.scopes.contains("agents") {
                    HStack(spacing: 14) {
                        Text(t("Allow")).font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary)
                        if request.scopes.contains("pty") { Toggle(t("Terminal"), isOn: $terminal).toggleStyle(.checkbox) }
                        if request.scopes.contains("agents") { Toggle(t("Agents"), isOn: $agents).toggleStyle(.checkbox) }
                    }.font(.system(size: 11.5))
                }
                if let s = request.spaces, !s.isEmpty {
                    Text(tn(s.count, "Limited to {count} Space.", "Limited to {count} Spaces.")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                }
            }
        }
    }
}

// MARK: - Space access requests (Melon Cloud grants)

/// What the owner sees when another device of the account asks to open a synced Space this Mac owns.
struct SpaceGrantRequest: Identifiable, Hashable {
    var grantId: String
    var spaceId: String
    var spaceName: String
    var deviceName: String
    var platform: String?
    var id: String { grantId }
}

struct SpaceGrantApprovalView: View {
    let request: SpaceGrantRequest
    let approve: () async throws -> Void
    let decline: () async throws -> Void
    let close: () -> Void

    var body: some View {
        ApprovalCard(icon: DeviceIcon.symbol(request.platform),
                     title: t("Let {deviceName} open “{spaceName}”?", ["deviceName": request.deviceName, "spaceName": request.spaceName]),
                     subtitle: t("{platformName} · signed in to your Melon account", ["platformName": DeviceIcon.platformName(request.platform)]),
                     approveTitle: t("Allow"),
                     approve: approve, decline: decline, close: close) {
            Text(t("It can use this Space’s files, terminals and agents on the computer that runs it, and nothing else. You can revoke it any time by turning off the Space’s sync with “Remove from all devices”."))
                .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}
