import Foundation
import Observation
import MelonKit

/// Pairing with a Melon Server from a link: what the pairing screen shows and does, free of UI (the Android app's screen
/// runs the same one, it links this file). The link's identity is verified, the device connects with its invitation, and
/// (unless it was pre-approved) waits while another device approves it.
@MainActor @Observable
final class PairingModel {
    enum Phase: Equatable {
        case scanning, connecting
        /// A link another app or a web page opened: nothing happens until the person says so.
        case confirm(link: String, addresses: [String])
        case waiting(words: String, fingerprint: String, expiresAt: Date?)
        case paired(String)
        case failed(String)
    }

    var phase: Phase = .scanning
    private(set) var serverName: String?
    @ObservationIgnored private var task: Task<Void, Never>?

    /// Ask before pairing with a link nobody scanned or pasted here. A link that can't be read goes straight to its error.
    func offer(_ url: String, model: AppModel) {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = try? PairLink(trimmed) else { return pair(trimmed, model: model) }
        serverName = parsed.name
        phase = .confirm(link: trimmed, addresses: parsed.urls.compactMap { URL(string: $0)?.host() })
    }

    func pair(_ url: String, model: AppModel) {
        switch phase {
        case .connecting, .waiting: return
        default: break
        }
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("melon-pair://") {
            phase = .failed(L("This code is from an older Melon. Update Melon on the computer, then create a new pairing code."))
            return
        }
        guard PairLink.looksLikeLink(trimmed) else { phase = .failed(L("That isn't a Melon pairing link.")); return }
        if model.isDemo { return demoPair() }
        let parsed: PairLink
        do { parsed = try PairLink(trimmed) } catch { phase = .failed(error.localizedDescription); return }
        serverName = parsed.name
        phase = .connecting
        Haptics.tap()
        task = Task {
            do {
                guard let hub = model.services?.environments else { throw MelonKitError.cloudUnavailable }
                let server = try await hub.pair(url: trimmed) { p in
                    switch p {
                    case .connecting: self.phase = .connecting
                    case .waitingForApproval(let words, let fp, let exp): self.phase = .waiting(words: words, fingerprint: fp, expiresAt: exp)
                    case .paired: break
                    }
                }
                Haptics.success()
                phase = .paired(server.name)
                await model.directory.refresh()
            } catch is CancellationError {
                phase = .scanning
            } catch {
                phase = Task.isCancelled ? .scanning : .failed(error.localizedDescription)
            }
        }
    }

    /// `MELON_DEMO=1`: walk the screens without a server (`MELON_DEMO_PAIR_HOLD=1` stays on the waiting screen).
    private func demoPair() {
        serverName = "MacBook Pro"
        phase = .connecting
        task = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled else { return }
            phase = .waiting(words: "k3vq m7tx p2aa", fingerprint: "k3vq-m7tx-p2aa-x9fd-41lm-qe2u-zz7c-b8wn",
                             expiresAt: .now.addingTimeInterval(600))
            if ProcessInfo.processInfo.environment["MELON_DEMO_PAIR_HOLD"] == "1" { return }
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            phase = .paired("MacBook Pro")
        }
    }

    /// Stops a pairing in progress (the screen went away).
    func stop() { task?.cancel() }

    func cancel() {
        task?.cancel()
        task = nil
        phase = .scanning
    }
}
