import SwiftUI
import AVFoundation
import MelonKit

/// Pair with a Melon Server from a `melon://pair?v=2&…` link: scanned (QR), pasted, or opened from another app. The link's
/// identity is verified, the phone connects with its invitation, and (unless it was pre-approved) waits while another
/// device approves it, showing the phone's short fingerprint so both screens can be compared.
struct PairView: View {
    var initialLink: String?
    var embedded = false
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var pairing = PairingModel()
    @State private var cameraDenied = false

    private var phase: PairingModel.Phase { pairing.phase }
    private var serverName: String? { pairing.serverName }

    var body: some View {
        let content = VStack(spacing: 18) {
            switch phase {
            case .scanning:
                scanner
            case .confirm(let link, let addresses):
                VStack(spacing: 12) {
                    StateView(symbol: "questionmark.circle", title: L("Pair with {serverName}?", ["serverName": serverName ?? L("this server")]),
                              message: L("Something asked Melon to open this pairing link. Pair only with your own computer, and only if you just asked for the link.")
                                  + (addresses.isEmpty ? "" : "\n\n" + addresses.joined(separator: "\n")),
                              actionTitle: L("Pair")) { pair(link) }
                    Button(L("Don’t Pair"), role: .cancel) { close() }
                        .buttonStyle(.glass)
                        .controlSize(.large)
                        .accessibilityIdentifier("pair-decline")
                }
                .padding(.bottom, 24)
            case .connecting:
                StateView(symbol: "lock.shield", title: L("Connecting…"), message: L("Checking {serverName}'s identity.", ["serverName": serverName ?? L("the server")]), progress: true)
            case .waiting(let words, let fingerprint, let expiresAt):
                PairingWaitView(serverName: serverName, words: words, fingerprint: fingerprint, expiresAt: expiresAt) { pairing.cancel() }
            case .paired(let name):
                StateView(symbol: "checkmark.circle.fill", title: L("Paired"), message: L("This phone can now open {name}'s Spaces.", ["name": name]),
                          actionTitle: L("Done")) { close() }
            case .failed(let why):
                StateView(symbol: "exclamationmark.triangle", title: L("Couldn't Pair"), message: why, actionTitle: L("Try Again")) {
                    pairing.phase = .scanning
                }
            }
        }
        .animation(.smooth, value: phase)
        .navigationTitle(L("Pair a Server"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if let initialLink, !initialLink.isEmpty, phase == .scanning { pairing.offer(initialLink, model: model) }
        }
        .onDisappear { pairing.stop() }

        if embedded {
            content
        } else {
            NavigationStack {
                content.toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { pairing.stop(); dismiss() } } }
            }
        }
    }

    private var scanner: some View {
        VStack(spacing: 16) {
            ZStack {
                if cameraDenied {
                    ContentUnavailableView(L("Camera Access Needed"), systemImage: "camera",
                                           description: Text(L("Allow camera access in Settings to scan, or paste the link below.")))
                } else {
                    QRScannerView { code in
                        if PairLink.looksLikeLink(code) || code.lowercased().hasPrefix("melon-pair://") { pair(code) }
                    } denied: {
                        cameraDenied = true
                    }
                    RoundedRectangle(cornerRadius: 28, style: .continuous)
                        .strokeBorder(.white.opacity(0.85), style: StrokeStyle(lineWidth: 3, dash: [26, 14]))
                        .padding(36)
                        .allowsHitTesting(false)
                }
            }
            .aspectRatio(1, contentMode: .fit)
            .clipShape(.rect(cornerRadius: 28, style: .continuous))
            .padding(.horizontal, 20)
            .accessibilityLabel(L("Camera viewfinder for the pairing code"))

            Text(L("In Melon on your computer, open Settings › Devices › Pair a Device and point the camera at the code."))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)

            HStack(spacing: 10) {
                TextField(L("Or paste a melon://pair link"), text: $link)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 48)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    .onSubmit { pair(link) }
                    .accessibilityIdentifier("pair-link-field")
                Button(L("Pair")) { pair(link) }
                    .buttonStyle(.glassProminent)
                    .disabled(!PairLink.looksLikeLink(link))
            }
            .padding(.horizontal, 20)
            Spacer(minLength: 0)
        }
        .padding(.top, 12)
    }

    private func pair(_ url: String) { pairing.pair(url, model: model) }

    private func close() {
        model.pendingPairURL = nil
        dismiss()
    }
}

/// "Waiting for approval on another device": the phone's short fingerprint words, to compare with the approval prompt.
struct PairingWaitView: View {
    var serverName: String?
    var words: String
    var fingerprint: String
    var expiresAt: Date?
    var cancel: () -> Void

    var body: some View {
        VStack(spacing: 22) {
            Spacer(minLength: 0)
            Image(systemName: "person.badge.clock")
                .font(.system(size: 46, weight: .regular))
                .symbolEffect(.pulse, options: .repeating)
                .foregroundStyle(.tint)
                .frame(width: 92, height: 92)
                .glassEffect(.regular, in: .circle)
                .accessibilityHidden(true)
            VStack(spacing: 8) {
                Text(L("Waiting for Approval"))
                    .font(.title2.weight(.semibold))
                Text(serverName.map { L("Approve this phone in Melon on another device that already has access to {name}.", ["name": $0]) } ?? L("Approve this phone in Melon on another device that already has access."))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            VStack(spacing: 10) {
                Text(L("Check that it shows"))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                HStack(spacing: 14) {
                    ForEach(Array(words.split(separator: " ").enumerated()), id: \.offset) { _, w in
                        Text(w.uppercased())
                            .font(.system(.title2, design: .monospaced).weight(.semibold))
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(L("Fingerprint words: {value}", ["value": words.map { String($0) }.joined(separator: " ")]))
                .accessibilityIdentifier("pair-fingerprint-words")
                Text(fingerprint)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
            .padding(.vertical, 20)
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity)
            .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
            if let expiresAt {
                Text("\(L("The code expires in")) \(Text(expiresAt, style: .timer))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Button(L("Cancel"), role: .cancel, action: cancel)
                .buttonStyle(.glass)
                .controlSize(.large)
        }
        .padding(24)
        .accessibilityIdentifier("pair-waiting")
    }
}

/// Camera QR scanner (AVFoundation metadata output).
struct QRScannerView: UIViewRepresentable {
    var found: (String) -> Void
    var denied: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.backgroundColor = .black
        let coordinator = context.coordinator
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            coordinator.start(in: view)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { ok in
                Task { @MainActor in if ok { coordinator.start(in: view) } else { denied() } }
            }
        default:
            Task { @MainActor in denied() }
        }
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {}

    static func dismantleUIView(_ view: PreviewView, coordinator: Coordinator) { coordinator.stop() }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let found: (String) -> Void
        private let session = AVCaptureSession()
        private var lastCode: String?
        private static let queue = DispatchQueue(label: "surf.melon.mobile.qr")

        init(found: @escaping (String) -> Void) { self.found = found }

        func start(in view: PreviewView) {
            guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input) else { return }
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
            view.previewLayer.session = session
            view.previewLayer.videoGravity = .resizeAspectFill
            nonisolated(unsafe) let session = self.session
            Self.queue.async { session.startRunning() }
        }

        func stop() {
            nonisolated(unsafe) let session = self.session
            Self.queue.async { session.stopRunning() }
        }

        nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
            let code = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue
            MainActor.assumeIsolated {
                guard let code, code != lastCode else { return }
                lastCode = code
                found(code)
            }
        }
    }
}
