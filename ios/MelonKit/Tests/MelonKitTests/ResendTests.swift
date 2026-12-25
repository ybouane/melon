import Testing
@testable import MelonKit

/// Which calls are sent again when the link drops under them.
@Suite struct ResendTests {
    @Test func browsingFilesSurvivesADroppedLink() {
        for method in ["fs.tree", "fs.resolve", "fs.read", "fs.readRange", "fs.readBase64", "fs.stat", "search.find"] {
            #expect(ConnectionCore.safeToResend(method, [:]), "\(method)")
        }
    }

    @Test func changingFilesIsNeverRepeated() {
        for method in ["fs.write", "fs.delete", "fs.rename", "fs.mkdir", "fs.upload", "fs.uploadChunk", "fs.copy"] {
            #expect(!ConnectionCore.safeToResend(method, [:]), "\(method)")
        }
    }
}
