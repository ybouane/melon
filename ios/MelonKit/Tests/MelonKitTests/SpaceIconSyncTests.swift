import Testing
@testable import MelonKit

@Test func anUploadedIconsPictureComesWithItsSpace() {
    let s = SyncMapper.space(id: "S", data: ["name": "S", "icon": "img:A-1", "iconImage": "iVBORw0KGgo="], share: nil)
    #expect(s?.icon == "img:A-1" && s?.iconImage == "iVBORw0KGgo=")
    // An emoji icon never carries a picture (one left over from an earlier upload is ignored).
    let e = SyncMapper.space(id: "S", data: ["name": "S", "icon": "🚀", "iconImage": "iVBORw0KGgo="], share: nil)
    #expect(e?.icon == "🚀" && e?.iconImage == nil)
}
