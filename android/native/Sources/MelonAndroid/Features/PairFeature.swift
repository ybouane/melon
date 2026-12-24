import Foundation
import MelonKit
import Observation

/// The pairing screen's state: the same `PairingModel` the iPhone's screen runs.
enum PairFeature {
    private static var model: AppModel { AppHost.model! }

    @Observable final class Screen {
        var pairing = PairingModel()
        /// The link the screen was opened with.
        @ObservationIgnored var link: String?
    }
    private static let screen = Screen()

    private struct State: Encodable {
        /// "scanning", "confirm", "connecting", "waiting", "paired" or "failed".
        var phase: String
        var serverName: String?
        var link: String?
        var addresses: [String] = []
        var words: String?
        var fingerprint: String?
        var expiresAt: Date?
        var message: String?
    }

    private struct Link: Decodable { var link: String? }

    static func register() {
        Bridge.topic("pair") { state() }
        // The screen appeared. A pairing under way for the same link carries on (the screen was only rebuilt).
        Bridge.action("pair.open") { (p: Link) in
            let busy: Bool = switch screen.pairing.phase {
            case .connecting, .waiting, .confirm: true
            default: false
            }
            if busy, screen.link == p.link { return }
            screen.pairing.stop()
            screen.pairing = PairingModel()
            screen.link = p.link
            if let link = p.link, !link.isEmpty { screen.pairing.offer(link, model: model) }
        }
        Bridge.action("pair.submit") { (p: Link) in if let link = p.link { screen.pairing.pair(link, model: model) } }
        Bridge.action("pair.cancel") { screen.pairing.cancel() }
        Bridge.action("pair.retry") { screen.pairing.phase = .scanning }
        Bridge.action("pair.close") { screen.pairing.stop(); screen.pairing = PairingModel(); screen.link = nil }
        Bridge.action("pair.done") { model.pendingPairURL = nil }
    }

    private static func state() -> State {
        var out = State(phase: "scanning", serverName: screen.pairing.serverName)
        switch screen.pairing.phase {
        case .scanning: break
        case .confirm(let link, let addresses): out.phase = "confirm"; out.link = link; out.addresses = addresses
        case .connecting: out.phase = "connecting"
        case .waiting(let words, let fingerprint, let expiresAt):
            out.phase = "waiting"; out.words = words; out.fingerprint = fingerprint; out.expiresAt = expiresAt
        case .paired(let name): out.phase = "paired"; out.serverName = name
        case .failed(let why): out.phase = "failed"; out.message = why
        }
        return out
    }
}
