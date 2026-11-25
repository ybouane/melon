import Foundation
import Testing
@testable import MelonVault

/// The notes key and notes records match the Core's (core/src/secure/vault.ts `notesKey` / `sealWithKey`), docs/NOTES.md §2.
@Test func notesKeyAndRecordMatchTheCore() throws {
    let keyring = Keyring(epoch: 1, keys: ["1": B64U.encode(Data(repeating: 1, count: 32))], idKey: "", discoveryKey: "",
                          accountId: "a", recoveryPublicKey: "")
    let nk = try #require(keyring.notesKeyData(epoch: 1))
    #expect(B64U.encode(nk) == "Dkvwu_2b925ZQ3rRQ-V0P_Zn0oGHCyu2So_T9PVLj0w")
    #expect(keyring.notesKeys == ["1": "Dkvwu_2b925ZQ3rRQ-V0P_Zn0oGHCyu2So_T9PVLj0w"])
    let data: JSONValue = .object(["noteId": .string("n_1"), "kind": .string("update"), "y": .string("AAEC")])
    let sealed = try Vault.sealNotesRecord(key: nk, epoch: 1, collection: "noteops", id: "u_1", data: data, nonce: Data(count: 12))
    #expect(sealed.c == "-Dn0C4lqWO28WCoQHwe9J1zt2ZweWz_EBotvJgIZbvWRlXyFvtRX6luOeFw9y7V4yI7d3MwiIYGTF1dSY3X977TeypdmLbNGzG2WOHhFU_xzB7AbsmWnG_iaI5B_ydaikX5D3U2ZRS2wVHt9FT-sgvpLhBZT4cDdc7FeqKzTwmYHhMQWq5Ec2X22v1oe9YZQOActruVh2iFMcrj6YRh6kgSgz7aXY-bjEFrXGh0NqQfNr4vXxPFIo0XDRFnP7KkvXT7EgII7hdHr-Aq0Cxcop-AeHu0XmtgdDiSLL52dqFHedjRWV9SFb0-4eGb64YX0xii_WHhE5CMbBdLn3oImQRRIdTSwNrBLuYCYI_v4QZE")
    let opened = Vault.openNotesRecord(keys: [1: nk], collection: "noteops", id: "u_1", record: sealed.jsonValue)
    #expect(opened == data)
    // Bound to its id, and not the records key.
    #expect(Vault.openNotesRecord(keys: [1: nk], collection: "noteops", id: "u_2", record: sealed.jsonValue) == nil)
    #expect(Vault.openRecord(keyring, collection: "noteops", id: "u_1", record: sealed.jsonValue) == nil)
}
