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
        #expect(HTMLAssets.assetPath("../img/a.png?v=2", from: "site/pages/index.html", kind: .media)?.path == "site/img/a.png")
        #expect(HTMLAssets.assetPath("a.css", from: "/tmp/out/index.html", kind: .style)?.within == "/tmp/out")
        for ref in ["/etc/a.png", "~/a.png", "file:///a.png", "https://x.test/a.png", "../../a.png", ".git/a.png", "key.pem", "%2e%2e/%2e%2e/a.png"] {
            #expect(HTMLAssets.assetPath(ref, from: "site/index.html", kind: .media) == nil, "\(ref)")
        }
        #expect(HTMLAssets.assetPath("../a.png", from: "/tmp/out/index.html", kind: .media) == nil)
        #expect(HTMLAssets.assetPath("a.json", from: "index.html", kind: .script) == nil)
    }
}
