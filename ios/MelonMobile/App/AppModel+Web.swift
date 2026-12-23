import CryptoKit
import UIKit
import WebKit

/// The WebKit side of `AppModel` (Android has its own, over System WebView).
typealias WebProfile = WKWebsiteDataStore
typealias TabImage = UIImage

extension AppModel {
    func makePage(for ref: TabRef) -> WebPage {
        let store: WKWebsiteDataStore
        switch ref {
        case .phone: store = .default()
        case .privateTab: store = privateStore
        case .synced(let id): store = Self.dataStore(forSpace: directory.tab(id: id)?.spaceId ?? "")
        }
        return WebPage(ref: ref, dataStore: store, blocksHostLocal: ref.isSynced)
    }

    /// Each synced Space keeps its own cookies and storage, like its desktop profile.
    static func dataStore(forSpace spaceId: String) -> WKWebsiteDataStore {
        let uuid = UUID(uuidString: spaceId) ?? {
            let d = Array(Insecure.MD5.hash(data: Data("melon-space:\(spaceId)".utf8)))
            return UUID(uuid: (d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13], d[14], d[15]))
        }()
        return WKWebsiteDataStore(forIdentifier: uuid)
    }
}

/// Puts away whatever keyboard is up.
@MainActor
enum Keyboard {
    static func dismiss() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
