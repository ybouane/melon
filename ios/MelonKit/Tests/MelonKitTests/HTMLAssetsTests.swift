import Foundation
import Testing
@testable import MelonKit

@Suite struct HTMLAssetsTests {
    @Test func policyComesBeforeAnythingThePageWrote() {
        for html in ["<header>x</header>", "<!-- <head> --><img src=x>", "<script>go()</script><head></head>"] {
            let page = HTMLAssets.withPolicy(html, policy: "default-src 'none'")
            #expect(page.hasPrefix("<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\""))
            #expect(page.hasSuffix(html))
        }
    }

    @Test func assetsStayInsideTheSpaceOrThePagesFolder() {
        #expect(HTMLAssets.assetPaths("../img/a.png?v=2", from: "site/pages/index.html", kind: .media).map(\.path) == ["site/img/a.png"])
        #expect(HTMLAssets.assetPaths("a.css", from: "/tmp/out/index.html", kind: .style).map(\.within) == ["/tmp/out"])
        for ref in ["~/a.png", "https://x.test/a.png", "//x.test/a.png", "../../a.png", "/../a.png", ".git/a.png", "key.pem", "%2e%2e/%2e%2e/a.png"] {
            #expect(HTMLAssets.assetPaths(ref, from: "site/index.html", kind: .media).isEmpty, "\(ref)")
        }
        #expect(HTMLAssets.assetPaths("../a.png", from: "/tmp/out/index.html", kind: .media).isEmpty)
        #expect(HTMLAssets.assetPaths("a.json", from: "index.html", kind: .script).isEmpty)
    }

    @Test func aRootPathIsLookedForFromThePagesFolderUp() {
        #expect(HTMLAssets.assetPaths("/img/a.png", from: "web/docs/index.html", kind: .media).map(\.path) ==
            ["web/docs/img/a.png", "web/docs/public/img/a.png", "web/img/a.png", "web/public/img/a.png", "img/a.png", "public/img/a.png", "/img/a.png"])
        #expect(HTMLAssets.assetPaths("/etc/a.png", from: "/tmp/out/index.html", kind: .media).map(\.path) == ["/tmp/out/etc/a.png", "/tmp/out/public/etc/a.png", "/etc/a.png"])
        #expect(HTMLAssets.assetPaths("/etc/a.png", from: "/tmp/out/index.html", kind: .media).allSatisfy { $0.within == "/tmp/out" })
    }

    @Test func aFullPathIsReadOnlyInsideTheFolderItIsHeldTo() {
        for (ref, path) in [("file:///Users/me/a%20b.png", "/Users/me/a b.png"), ("C:\\site\\a.png", "C:/site/a.png"), ("file:///C:/site/a.png", "C:/site/a.png")] {
            let at = HTMLAssets.assetPaths(ref, from: "index.html", kind: .media)
            #expect(at.map(\.path) == [path], "\(ref)")
            #expect(at.allSatisfy { $0.absolute && $0.within == "." })
        }
        #expect(HTMLAssets.assetPaths("file:///Users/me/app.js", from: "web/index.html", kind: .script).map(\.within) == ["web"])
        #expect(HTMLAssets.assetPaths("file:///Users/me/.ssh/a.png", from: "index.html", kind: .media).isEmpty)
    }

    @Test func aLinkMayNameAnyFile() {
        #expect(HTMLAssets.assetPaths("about.html#team", from: "site/index.html", kind: .link).map(\.path) == ["site/about.html"])
        for ref in ["docs/", "https://x.test/a", ".env", "#top"] {
            #expect(HTMLAssets.assetPaths(ref, from: "index.html", kind: .link).isEmpty, "\(ref)")
        }
    }

    @Test func onlyOurScriptsMessagesAreHeard() {
        let token = "abc-123"
        #expect(HTMLAssets.message(["melonPreview": token, "link": "a.html"], token: token) == .link("a.html"))
        #expect(HTMLAssets.message(["melonPreview": token, "blocked": true], token: token) == .blocked)
        #expect(HTMLAssets.message(["melonPreview": "guess", "link": "a.html"], token: token) == nil)
        #expect(HTMLAssets.message(["link": "a.html"], token: "") == nil)
        let page = HTMLAssets.withPolicy("<script>page()</script>", policy: "x", helper: HTMLAssets.previewHelper(token))
        #expect(page.range(of: token)!.lowerBound < page.range(of: "page()")!.lowerBound)
    }

    @Test func scriptsComeFromThePagesFolderOrBelow() {
        #expect(HTMLAssets.assetPaths("../lib/app.js", from: "site/pages/index.html", kind: .script).isEmpty)
        #expect(HTMLAssets.assetPaths("js/app.js", from: "site/index.html", kind: .script).map(\.path) == ["site/js/app.js"])
        #expect(HTMLAssets.assetPaths("/config.js", from: "site/index.html", kind: .script).map(\.path) == ["site/config.js", "site/public/config.js"])
    }

    @Test func localFilesArePutInThePage() async {
        let files = ["web/img/a.png": "A", "web/css/b.png": "B", "web/docs/c.woff2": "C", "web/css/s.css": "p{background:url(\"b.png\")}",
                     "web/docs/app.js": "go()", "web/docs/p.jpg": "P"]
        let page = await HTMLAssets.inline("""
        <link rel="stylesheet" href="/css/s.css"><style>@font-face{src:url('c.woff2')}</style><div style="background:url('/img/a.png')"></div>\
        <img data-x="1" srcset="/img/a.png 1x, //cdn.test/i.png 2x"><video poster="p.jpg" src="https://x.test/v.mp4"></video><script src="app.js"></script>
        """, from: "web/docs/index.html") { at in files[at.path].map { Data($0.utf8) } }
        let a = "data:image/png;base64,QQ=="
        #expect(page.contains("<style>p{background:url(data:image/png;base64,Qg==)}</style>"))
        #expect(page.contains("src:url(data:font/woff2;base64,Qw==)"))
        #expect(page.contains("style=\"background:url(\(a))\""))
        #expect(page.contains("srcset=\"\(a) 1x, https://cdn.test/i.png 2x\""))
        #expect(page.contains("poster=\"data:image/jpeg;base64,UA==\" src=\"https://x.test/v.mp4\""))
        #expect(page.contains("<script>go()</script>"))
    }
}
