import Foundation

/// Android's side of `FaviconStore`: Kotlin decodes the picture (BitmapFactory) and hands back a small PNG.
extension FaviconStore {
    /// Nothing to mark: the app opts out of Android's backup altogether.
    static func excludeFromBackup(_ directory: inout URL) {}

    static func normalized(_ data: Data) -> Data? {
        guard let png = Bridge.sync("favicon.normalize", data), !png.isEmpty else { return nil }
        return png
    }
}
