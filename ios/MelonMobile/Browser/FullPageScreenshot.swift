import PDFKit
import UIKit
import WebKit

/// The "Full Page" choice in the system screenshot editor: while a web page is on screen, a screenshot also offers the
/// whole page (as Safari does), made by WebKit as a one-page PDF with the part that was on screen marked.
@MainActor
final class FullPageScreenshot: NSObject, UIScreenshotServiceDelegate {
    static let shared = FullPageScreenshot()

    /// The page a screenshot taken now would show, or nil when something else covers it.
    private var currentPage: () -> WebPage? = { nil }

    /// Become every window scene's screenshot delegate (the service keeps it weakly; `shared` keeps it alive).
    func install(page: @escaping () -> WebPage?) {
        currentPage = page
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes where scene.screenshotService?.delegate !== self {
            scene.screenshotService?.delegate = self
        }
        #if DEBUG
        // Test hook: write the full-page PDF and the on-screen rect a screenshot would get, a few seconds in.
        if let out = ProcessInfo.processInfo.environment["MELON_TEST_FULLPAGE"], !testRan {
            testRan = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [self] in
                for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
                    guard let service = scene.screenshotService else { continue }
                    screenshotService(service) { data, index, rect in
                        try? data?.write(to: URL(fileURLWithPath: out))
                        try? "\(data?.count ?? -1) \(index) \(NSCoder.string(for: rect))".write(toFile: out + ".txt", atomically: true, encoding: .utf8)
                    }
                    break
                }
            }
        }
        #endif
    }
    #if DEBUG
    private var testRan = false
    #endif

    nonisolated func screenshotService(_ screenshotService: UIScreenshotService,
                                       generatePDFRepresentationWithCompletion completionHandler: @escaping (Data?, Int, CGRect) -> Void) {
        nonisolated(unsafe) let done = completionHandler
        MainActor.assumeIsolated {
            // Only the page itself, not a sheet or menu presented over it.
            let top = JSDialogs.topViewController()
            guard let page = currentPage(), page.url != nil, top != nil, top === top?.view.window?.rootViewController else {
                return done(nil, 0, .zero)
            }
            let webView = page.webView
            let scroll = webView.scrollView
            // What is on screen, in the page's own points (the PDF's units before WebKit scales it to its page box).
            let zoom = max(scroll.zoomScale, 0.01)
            let visible = CGRect(x: (scroll.contentOffset.x + scroll.adjustedContentInset.left) / zoom,
                                 y: (scroll.contentOffset.y + scroll.adjustedContentInset.top) / zoom,
                                 width: (scroll.bounds.width - scroll.adjustedContentInset.left - scroll.adjustedContentInset.right) / zoom,
                                 height: (scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom) / zoom)
            let contentWidth = scroll.contentSize.width / zoom
            webView.createPDF(configuration: WKPDFConfiguration()) { result in
                guard case .success(let data) = result, let box = PDFDocument(data: data)?.page(at: 0)?.bounds(for: .mediaBox),
                      box.width > 0, contentWidth > 0 else {
                    return done(nil, 0, .zero)
                }
                // PDF space: points scaled to the page box, origin at the bottom left.
                let s = box.width / contentWidth
                let rect = CGRect(x: visible.minX * s, y: box.height - (visible.minY + visible.height) * s,
                                  width: visible.width * s, height: visible.height * s)
                done(data, 0, rect.intersection(box))
            }
        }
    }
}
