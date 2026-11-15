import SwiftUI
import AVFoundation
import MelonKit

/// Pair with a computer from a `melon-pair://` link: scanned (QR), pasted, or opened from another app.
struct PairView: View {
    var initialLink: String?
    var embedded = false
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var phase: Phase = .scanning
    @State private var cameraDenied = false

    enum Phase: Equatable { case scanning, pairing, paired, failed(String) }

    var body: some View {
        let content = VStack(spacing: 18) {
            switch phase {
            case .scanning:
                scanner
            case .pairing:
                StateView(symbol: "link", title: "Pairing…", message: "Checking the computer's identity.", progress: true)
            case .paired:
                StateView(symbol: "checkmark.circle.fill", title: "Paired", message: "Its synced Spaces are now available in the drawer.",
                          actionTitle: "Done") { close() }
            case .failed(let why):
                StateView(symbol: "exclamationmark.triangle", title: "Couldn't Pair", message: why, actionTitle: "Try Again") {
                    phase = .scanning
                }
            }
        }
        .navigationTitle("Pair a Computer")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if let initialLink, !initialLink.isEmpty { pair(initialLink) }
        }

        if embedded {
            content
        } else {
            NavigationStack {
                content.toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            }
        }
    }

    private var scanner: some View {
        VStack(spacing: 16) {
            ZStack {
                if cameraDenied {
                    ContentUnavailableView("Camera Access Needed", systemImage: "camera",
                                           description: Text("Allow camera access in Settings to scan, or paste the link below."))
                } else {
                    QRScannerView { code in
                        if code.lowercased().hasPrefix("melon-pair://") { pair(code) }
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
            .accessibilityLabel("Camera viewfinder for the pairing code")

            Text("In Melon on your computer, open Settings › Devices › Pair a Phone and point the camera at the code.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 28)

            HStack(spacing: 10) {
                TextField("Or paste a melon-pair:// link", text: $link)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 48)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    .onSubmit { pair(link) }
                Button("Pair") { pair(link) }
                    .buttonStyle(.glassProminent)
                    .disabled(!link.lowercased().hasPrefix("melon-pair://"))
            }
            .padding(.horizontal, 20)
            Spacer(minLength: 0)
        }
        .padding(.top, 12)
    }

    private func pair(_ url: String) {
        guard phase != .pairing else { return }
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("melon-pair://") else { phase = .failed("That isn't a Melon pairing link."); return }
        phase = .pairing
        Haptics.tap()
        Task {
            do {
                guard let hub = model.services?.environments else { throw MelonKitError.cloudUnavailable }
                try await hub.pair(url: trimmed)
                Haptics.success()
                phase = .paired
                await model.directory.refresh()
            } catch {
                phase = .failed(error.localizedDescription)
            }
        }
    }

    private func close() {
        model.pendingPairURL = nil
        dismiss()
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
