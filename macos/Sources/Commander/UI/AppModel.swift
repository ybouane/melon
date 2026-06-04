import Foundation
import SwiftUI

/// Observable state backing the native chrome (PLAN.md §4: chrome is SwiftUI). Reads Spaces and
/// activity from the Core via CommanderClient; the web content area renders the panes.
@MainActor
final class AppModel: ObservableObject {
    @Published var connected = false
    @Published var spaces: [Space] = []
    @Published var activeSpaceId: String?
    @Published var spaceStatus: [String: AmbientStatus] = [:]

    let client = CommanderClient()

    func start() {
        client.onConnected = { [weak self] up in
            Task { @MainActor in
                self?.connected = up
                if up { await self?.refresh() }
            }
        }
        client.onEvent = { [weak self] event, payload in
            Task { @MainActor in self?.handleEvent(event, payload) }
        }
        client.connect()
    }

    func refresh() async {
        do {
            let list = try await client.call("spaces.list", as: [Space].self)
            spaces = list
            if activeSpaceId == nil { activeSpaceId = list.first?.id }
        } catch {
            NSLog("[Commander] spaces.list failed: \(error.localizedDescription)")
        }
    }

    private func handleEvent(_ event: String, _ payload: Data) {
        switch event {
        case "space.updated", "space.removed":
            Task { await refresh() }
        case "activity.updated":
            if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
               let snap = obj["snapshot"] as? [String: Any],
               let status = snap["spaceStatus"] as? [String: String] {
                spaceStatus = status.compactMapValues { AmbientStatus(rawValue: $0) }
            }
        default:
            break
        }
    }

    func createSpace(name: String, folder: String?) {
        var params: [String: Any] = ["name": name]
        if let folder, !folder.isEmpty { params["folder"] = ["path": folder] }
        Task {
            _ = try? await client.call("spaces.create", params: params, as: Space.self)
            await refresh()
        }
    }
}
