import Testing
@testable import MelonKit

@Suite struct MarkdownHTMLTests {
    @Test func formatsWhatAFileUsuallyHas() {
        let page = MarkdownHTML.page("# Title\n\nSome **bold**, *slanted* and `a<b` code, [site](https://x.test/a_b_c).\n\n- one\n- [x] done\n\n```\n<tag>\n```\n\n![pic](img/a_1.png)")
        #expect(page.contains("<h1>Title</h1>"))
        #expect(page.contains("<strong>bold</strong>, <em>slanted</em> and <code>a&lt;b</code> code, <a href=\"https://x.test/a_b_c\">site</a>."))
        #expect(page.contains("<pre><code>&lt;tag&gt;</code></pre>"))
        #expect(page.contains("<img alt=\"pic\" src=\"img/a_1.png\">"))
        #expect(page.contains("&#9745; done"))
    }

    @Test func htmlInTheFileStaysText() {
        let page = MarkdownHTML.page("<script>go()</script> [x](javascript:go())")
        #expect(!page.contains("<script>go()"))
        #expect(!page.contains("href=\"javascript:"))
    }
}
