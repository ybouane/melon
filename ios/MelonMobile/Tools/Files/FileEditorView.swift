import AVFoundation
import SwiftUI
import MelonKit

/// One file of a Space: code and text in a highlighted, scrollable, editable view; video and audio streamed from the
/// computer as they play; images, SVG, PDF and QuickLook documents previewed from a local copy; anything else offered
/// to save. Saving text checks the file's mtime first so a change made on the computer since it was opened isn't
/// silently overwritten. A file that isn't there offers the files of that name elsewhere in the Space.
struct FileEditorView: View {
    let ctx: ToolContext
    @State private var model: FileEditorModel
    @State private var media = FileEditorMedia()
    @State private var controller: CodeEditorController
    @State private var editing = false
    @State private var suggestion: String?
    /// A Markdown file shows its source instead of the rendered document while being read (the preview is the default).
    @State private var markdownSource = false
    /// …and the rendered document of the unsaved text instead of the source while being edited.
    @State private var markdownEditPreview = false
    /// An HTML file opens as its source; Preview runs it in a sandbox.
    @State private var htmlPreview = false
    @Environment(\.openURL) private var openURL
    @Environment(AppModel.self) private var app
    @State private var htmlWebOnce = false
    @State private var htmlWebAlways = false
    @State private var htmlBlocked = false
    /// A file of the Space a link in the preview names.
    @State private var htmlLink: HTMLLink?
    @AppStorage("files.wrapLines") private var wraps = true
    @AppStorage("files.lineNumbers") private var lineNumbers = true

    /// `fallbacks`: other places the file may be (see `FileEditorModel.fallbacks`).
    /// `line`: the line to show first (a search result).
    init(ctx: ToolContext, path: String, line: Int? = nil, fallbacks: [String] = []) {
        self.ctx = ctx
        _controller = State(initialValue: CodeEditorController(line: line))
        // A Markdown result is a line of the source, not of the rendered document.
        _markdownSource = State(initialValue: line != nil)
        _model = State(initialValue: FileEditorModel(ctx: ctx, path: path, fallbacks: fallbacks))
    }

    private var actions: FileActions { model.actions }
    private var shownPath: String { model.shownPath }
    private var name: String { model.name }
    private var showsHTMLPreview: Bool { model.isHTML && htmlPreview && !editing }
    private var showsMarkdownPreview: Bool { model.isMarkdown && (editing ? markdownEditPreview : !markdownSource) }

    private struct HTMLLink: Identifiable { var id: String { path }; var path: String }

    private var htmlWeb: Bool { htmlWebOnce || htmlWebAlways }

    /// The file as its preview shows it, edits included.
    private func printFile() {
        let source = editing ? controller.text : model.content
        let (markdown, path, web) = (model.isMarkdown, shownPath, htmlWebOnce || HTMLPage.allowsWeb(ctx.spaceId))
        Task { @MainActor in
            let page = await HTMLPage.printable(source, markdown: markdown, ctx: ctx, path: path, web: web && !markdown)
            PagePrinter.print(page, name: name)
        }
    }

    private var htmlPage: some View {
        VStack(spacing: 0) {
            if htmlWeb || htmlBlocked { htmlWebBar }
            HTMLPreview(source: model.content, ctx: ctx, path: shownPath, web: htmlWeb) { heard($0) }
                .ignoresSafeArea(.container, edges: .bottom)
        }
        .onAppear { htmlWebAlways = HTMLPage.allowsWeb(ctx.spaceId) }
        .onChange(of: shownPath) { htmlWebOnce = false; htmlBlocked = false }
        .sheet(item: $htmlLink) { link in
            NavigationStack {
                FileEditorView(ctx: ctx, path: link.path)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { htmlLink = nil } } }
            }
        }
    }

    private var htmlWebBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(htmlWeb ? (htmlWebAlways ? L("Web content is allowed in this Space.") : L("Web content is allowed."))
                         : L("This page tried to load content from the web."))
                .font(.footnote).foregroundStyle(.secondary)
            HStack {
                if htmlWeb {
                    Button(L("Stop Allowing")) {
                        HTMLPage.setAllowsWeb(false, spaceId: ctx.spaceId)
                        htmlWebAlways = false
                        htmlWebOnce = false
                        htmlBlocked = false
                    }
                } else {
                    Button(L("Allow Once")) { htmlWebOnce = true }
                    Button(L("Always in This Space")) {
                        HTMLPage.setAllowsWeb(true, spaceId: ctx.spaceId)
                        htmlWebAlways = true
                    }
                }
            }
            .buttonStyle(.bordered).controlSize(.small)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal).padding(.vertical, 8)
        .background(.bar)
    }

    private func heard(_ message: HTMLAssets.Message) {
        switch message {
        case .blocked:
            htmlBlocked = true
        case .link(let href):
            let from = shownPath
            Task { @MainActor in
                switch await HTMLPage.target(href, ctx: ctx, path: from) {
                case .web(let url) where url.scheme?.lowercased() == "mailto": openURL(url)
                case .web(let url): app.newTab(url: url, in: ctx.spaceId)
                case .file(let path): htmlLink = HTMLLink(path: path)
                case nil: break
                }
            }
        }
    }

    var body: some View {
        Group {
            switch model.phase {
            case .loading:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let why):
                StateView(symbol: "doc.questionmark", title: L("Can't Open File"), message: why, actionTitle: L("Try Again")) { Task { await load() } }
            case .text:
                ZStack {
                    // While editing, the editor stays under the preview: it holds the unsaved text, its undo and caret.
                    if editing || !showsMarkdownPreview {
                        CodeEditorView(content: model.content, contentID: model.contentID, language: model.language, editable: editing, wraps: wraps,
                                       lineNumbers: lineNumbers, controller: controller)
                            .ignoresSafeArea(.container, edges: .bottom)
                            .opacity(showsMarkdownPreview ? 0 : 1)
                            .accessibilityHidden(showsMarkdownPreview)
                    }
                    if showsMarkdownPreview {
                        MarkdownPreview(source: editing ? controller.text : model.content, ctx: ctx, path: shownPath)
                    }
                    if showsHTMLPreview {
                        htmlPage
                    }
                }
            case .confirm:
                StateView(symbol: FileTypes.symbol(forPath: shownPath, isDirectory: false), title: name,
                          message: L("{size}. Melon copies it from {computer} to show it on this phone.", ["size": bytes(model.file?.size ?? 0), "computer": ctx.computer]),
                          actionTitle: L("Preview")) { model.startDownload() }
            case .downloading(let received):
                DownloadProgressView(name: name, received: received, total: model.file?.size ?? 0) { model.cancelDownload() }
            case .preview(let url):
                preview(url)
            case .streaming:
                if let player = media.player { MediaPlayerView(player: player) }
            case .missing:
                MissingFileView(path: shownPath, computer: ctx.computer, suggestions: model.suggestions) { suggestion = $0 }
            case .noPreview(let url):
                StateView(symbol: FileTypes.symbol(forPath: shownPath, isDirectory: false), title: L("No Preview"),
                          message: L("The phone can't show this kind of file. Save it to Files or share it to open it in another app."),
                          actionTitle: L("Save to Files")) { actions.perform(.saveToFiles, path: shownPath, ctx: ctx, local: url) }
            }
        }
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .confirmationDialog(L("This file changed on {computer} since you opened it.", ["computer": ctx.computer]), isPresented: $model.conflict, titleVisibility: .visible) {
            Button(L("Reload Their Version"), role: .destructive) { Task { await load() } }
            Button(L("Overwrite With Mine")) { Task { await save(force: true) } }
            Button(L("Cancel"), role: .cancel) {}
        }
        .alert(L("Files"), isPresented: Binding(get: { model.message != nil }, set: { if !$0 { model.message = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.message ?? "") }
        .fileActions(actions)
        .navigationDestination(item: $suggestion) { p in
            FileEditorView(ctx: ctx, path: p)
        }
        .task { await load() }
        .onDisappear {
            model.stopDownload()
            media.stop()
        }
    }

    private func load() async {
        editing = false
        model.presenter = media
        await model.load()
    }

    // MARK: Preview

    @ViewBuilder private func preview(_ url: URL) -> some View {
        switch model.kind {
        case .image:
            if let image = media.image { ZoomableImageView(image: image).ignoresSafeArea(.container, edges: .bottom) }
            else { QuickLookPreview(url: url) }
        case .svg: SVGView(url: url).ignoresSafeArea(.container, edges: .bottom)
        case .video, .audio: MediaPlayerView(player: media.player ?? AVPlayer(url: url))
        case .pdf: PDFPreview(url: url).ignoresSafeArea(.container, edges: .bottom)
        default: QuickLookPreview(url: url)
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if model.phase == .text {
            if model.isMarkdown {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        if editing {
                            if !markdownEditPreview { controller.endEditing() }
                            markdownEditPreview.toggle()
                        } else {
                            markdownSource.toggle()
                        }
                    } label: {
                        Image(systemName: showsMarkdownPreview ? "doc.plaintext" : "doc.richtext")
                    }
                    .accessibilityLabel(showsMarkdownPreview ? L("Show Source") : L("Show Preview"))
                }
            }
            if model.isHTML, !editing {
                ToolbarItem(placement: .primaryAction) {
                    Button { htmlPreview.toggle() } label: { Image(systemName: htmlPreview ? "doc.plaintext" : "safari") }
                        .accessibilityLabel(htmlPreview ? L("Show Source") : L("Show Preview"))
                }
            }
            ToolbarItem(placement: .primaryAction) {
                if model.saving { ProgressView() }
                else if model.lossy {
                    Text(L("Read-only")).font(.footnote).foregroundStyle(.secondary)
                        .accessibilityHint(L("This file isn't UTF-8 text"))
                }
                else if editing {
                    Button(L("Save")) { Task { await save(force: false) } }.disabled(!controller.isDirty)
                } else {
                    Button(L("Edit")) {
                        let fromPreview = showsMarkdownPreview
                        markdownEditPreview = false
                        editing = true
                        // From a Markdown preview the editor appears first: focus it once it's there.
                        if fromPreview {
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(80))
                                controller.beginEditing()
                            }
                        } else {
                            controller.beginEditing()
                        }
                    }
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if !showsMarkdownPreview {
                        Button(L("Find"), systemImage: "magnifyingglass") { controller.find() }
                        Toggle(isOn: $wraps) { Label(L("Wrap Lines"), systemImage: "text.word.spacing") }
                        Toggle(isOn: $lineNumbers) { Label(L("Line Numbers"), systemImage: "list.number") }
                        Divider()
                    }
                    Button(L("Save to Files"), systemImage: "square.and.arrow.down") { actions.exportURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    if model.isMarkdown || model.isHTML {
                        Button(L(L("Print…")), systemImage: "printer") { printFile() }
                    }
                    Button(L("Share"), systemImage: "square.and.arrow.up") { actions.shareURL = textFileURL().map { IdentifiedURL(url: $0) } }
                    if editing, controller.isDirty {
                        Divider()
                        Button(L("Revert Changes"), systemImage: "arrow.uturn.backward", role: .destructive) {
                            editing = false
                            model.revert()
                            // Previewing, the editor is gone before it can reload: nothing is unsaved any more.
                            controller.markSaved()
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityLabel(L("More"))
            }
        } else if let source = model.saveSource {
            ToolbarItem(placement: .primaryAction) { saveMenu(source.local) }
        }
    }

    /// Save to Files (the phone's download), Save to Photos, Share: from the phone's copy, or downloaded first with
    /// progress (a streamed video, a big file not previewed yet).
    private func saveMenu(_ url: URL?) -> some View {
        Menu {
            Button(L("Save to Files"), systemImage: "square.and.arrow.down") { actions.perform(.saveToFiles, path: shownPath, ctx: ctx, local: url) }
            if model.kind.savesToPhotos {
                Button(model.kind == .video ? L("Save to Photos") : L("Save Image to Photos"), systemImage: "photo.badge.plus") {
                    actions.perform(.saveToPhotos, path: shownPath, ctx: ctx, local: url)
                }
            }
            Button(L(L("Share…")), systemImage: "square.and.arrow.up") { actions.perform(.share, path: shownPath, ctx: ctx, local: url) }
            if model.canShowAsText {
                Divider()
                Button(L("Show as Text"), systemImage: "doc.plaintext") { Task { await model.showAsText() } }
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .disabled(actions.transfer != nil)
        .accessibilityLabel(L("Save or Share"))
    }

    // MARK: Saving

    private func save(force: Bool) async {
        if await model.save(controller.text, force: force) {
            controller.markSaved()
            editing = false
            controller.endEditing()
        }
    }

    /// Reading a rendered Markdown file there is no editor view to ask.
    private func textFileURL() -> URL? { model.textFile(editing ? controller.text : model.content) }

    private func bytes(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
}

/// The parts of showing a file that need Apple's frameworks: the decoded picture and the player.
@Observable @MainActor
final class FileEditorMedia: FilePresenter {
    private(set) var image: UIImage?
    private(set) var player: AVPlayer?
    @ObservationIgnored private var stream: RemoteMediaStream?
    @ObservationIgnored private var airPlayWatch: [Any] = []
    @ObservationIgnored private var servingAirPlay = false

    /// False when the file can't be played that way (an older Melon without ranged reads, or a format AVFoundation
    /// can't play): it is then copied over and shown as before.
    func startStreaming(_ file: RemoteFile, session: RemoteSession) async -> Bool {
        let s = RemoteMediaStream(file: file, session: session)
        guard await MediaPlayerView.isPlayable(s.asset) else { s.cancelAll(); return false }
        stream = s
        player = AVPlayer(playerItem: AVPlayerItem(asset: s.asset))
        watchAirPlay()
        return true
    }

    /// A TV can't open the app's own stream: once AirPlay is chosen, the player moves to an address it can.
    private func watchAirPlay() {
        guard let player else { return }
        airPlayWatch = [
            NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.serveIfAirPlaying() }
            },
            player.observe(\.isExternalPlaybackActive) { [weak self] _, _ in
                Task { @MainActor in self?.serveIfAirPlaying() }
            },
        ]
        serveIfAirPlaying()
    }

    private func serveIfAirPlaying() {
        guard !servingAirPlay, let player, let stream,
              player.isExternalPlaybackActive || AVAudioSession.sharedInstance().currentRoute.outputs.contains(where: { $0.portType == .airPlay })
        else { return }
        servingAirPlay = true
        Task {
            guard let url = await stream.serve(), self.stream === stream else { servingAirPlay = false; return }
            let time = player.currentTime()
            let playing = player.rate > 0 || player.currentItem?.status == .failed
            player.replaceCurrentItem(with: AVPlayerItem(url: url))
            await player.seek(to: time)
            if playing { player.play() }
        }
    }

    func prepare(_ url: URL, kind: FilePreviewKind) async -> (preview: Bool, kind: FilePreviewKind) {
        switch kind {
        case .image:
            image = await Task.detached(priority: .userInitiated) { ZoomableImageView.load(url) }.value
            return (true, kind)
        case .video, .audio:
            if await MediaPlayerView.isPlayable(AVURLAsset(url: url)) {
                player = AVPlayer(url: url)
                return (true, kind)
            }
            // WebM, MKV…: QuickLook may still manage
            return (QuickLookPreview.canPreview(url), .document)
        case .svg, .pdf:
            return (true, kind)
        default:
            return (QuickLookPreview.canPreview(url), kind)
        }
    }

    func stop() {
        player?.pause()
        airPlayWatch.forEach { ($0 as? NSObjectProtocol).map(NotificationCenter.default.removeObserver) }
        airPlayWatch = []
        stream?.cancelAll()
    }
}

/// A file that isn't there (a stale link, a moved file), and the files of its name elsewhere in the Space to open
/// instead, as the desktop's "Did you mean".
private struct MissingFileView: View {
    let path: String
    let computer: String
    /// nil while searching.
    let suggestions: [String]?
    let open: (String) -> Void

    var body: some View {
        List {
            Section {
                VStack(spacing: 10) {
                    Image(systemName: "doc.questionmark").font(.system(size: 40, weight: .light)).foregroundStyle(.secondary)
                    Text(L("File Not Found")).font(.title3.weight(.semibold))
                    Text(L("{path} isn't on {computer}. It may have moved or been deleted.", ["path": path, "computer": computer]))
                        .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .textSelection(.enabled)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .listRowBackground(Color.clear)
            }
            if let suggestions {
                if !suggestions.isEmpty {
                    Section(L("Did You Mean")) {
                        ForEach(suggestions, id: \.self) { p in
                            Button { open(p) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: FileTypes.symbol(forPath: p, isDirectory: false))
                                        .foregroundStyle(.secondary).frame(width: 22)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text((p as NSString).lastPathComponent).foregroundStyle(.primary).lineLimit(1)
                                        let dir = (p as NSString).deletingLastPathComponent
                                        Text(dir.isEmpty ? L("Space folder") : dir).font(.caption).foregroundStyle(.secondary)
                                            .lineLimit(1).truncationMode(.head)
                                    }
                                    Spacer(minLength: 0)
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } else {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L("Looking for files with this name…")).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .accessibilityIdentifier("missing-file")
    }
}
