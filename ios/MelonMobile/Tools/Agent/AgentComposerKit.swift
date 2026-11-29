import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import MelonKit

// MARK: - Models and providers

/// The agents a Space's computer can run and their models, as the desktop's picker sees them: `agents.platforms` for the
/// Space (providers belong to the machine the Space runs on), then each installed provider's real model list.
@Observable @MainActor
final class AgentCatalog {
    struct Model: Identifiable, Hashable {
        var id: String
        var label: String
        var harness: String
        var available: Bool
        var efforts: [String]
        var hidden: Bool
    }

    struct Provider: Identifiable, Hashable {
        var id: String
        var label: String
        var available: Bool
        var models: [Model]
        /// The subscription's usage windows the provider last reported on this machine (5-hour, weekly, …).
        var planLimits: [PlanLimit] = []
    }

    /// One usage window of the plan ("five_hour", "seven_day", …), as `agents.platforms` reports it.
    struct PlanLimit: Hashable {
        var window: String
        /// 0–1 of the window used.
        var used: Double
        var resetsAt: Date?
        /// When the provider last reported it (with a reply in some session on that machine).
        var at: Date?
    }

    /// The plan windows of the provider a conversation runs on (Claude first when unknown), unexpired.
    func planLimits(for provider: String?) -> [PlanLimit] {
        let p = providers.first(where: { $0.id == provider && !$0.planLimits.isEmpty }) ?? providers.first(where: { $0.id == "claude" && !$0.planLimits.isEmpty })
        let now = Date()
        return (p?.planLimits ?? []).filter { ($0.resetsAt ?? .distantFuture) > now }
    }

    @ObservationIgnored private var planFetchedAt: Date?
    /// The usage windows again (other sessions on the machine report them too), at most every 30 s unless `force`
    /// (the person tapped the meter).
    func refreshPlan(force: Bool = false) async {
        if !force, let at = planFetchedAt, Date().timeIntervalSince(at) < 30 { return }
        planFetchedAt = Date()
        guard let list = try? await session.call("agents.platforms", ["spaceId": .string(spaceId)]).array else { return }
        for j in list {
            guard let id = j["id"]?.string, let i = providers.firstIndex(where: { $0.id == id }) else { continue }
            let fresh = Self.planLimits(j)
            if providers[i].planLimits != fresh { providers[i].planLimits = fresh }
        }
    }

    nonisolated private static func planLimits(_ j: JSON) -> [PlanLimit] {
        (j["planLimits"]?.array ?? []).compactMap { l in
            guard let w = l["window"]?.string, let used = l["used"]?.number, used.isFinite else { return nil }
            return PlanLimit(window: w, used: max(0, used), resetsAt: l["resetsAt"]?.number.map { Date(timeIntervalSince1970: $0 / 1000) },
                             at: l["at"]?.number.flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil })
        }
    }

    private(set) var providers: [Provider] = []
    private(set) var loading = false
    private(set) var error: String?
    /// The last model/effort used per provider, from any device (`agents.defaults`): what new threads start with.
    private(set) var defaults: [String: AgentModelChoice] = [:]
    /// What this phone last used per provider (older Cores have no `agents.defaults`).
    let phone = AgentPhoneDefaults()

    let session: RemoteSession
    let spaceId: String

    init(session: RemoteSession, spaceId: String) {
        self.session = session
        self.spaceId = spaceId
    }

    func load() async {
        guard providers.isEmpty, !loading else { return }
        loading = true
        defer { loading = false }
        Task { await loadDefaults() }
        do {
            let list = try await session.call("agents.platforms", ["spaceId": .string(spaceId)]).array ?? []
            providers = list.compactMap(Self.provider)
            error = nil
        } catch {
            self.error = error.localizedDescription
            return
        }
        // The real model lists, for the providers that are installed.
        await withTaskGroup(of: (String, [Model]).self) { group in
            for p in providers where p.available {
                group.addTask { [session, spaceId] in
                    let r = try? await session.call("agents.detectModels", ["platform": .string(p.id), "spaceId": .string(spaceId)])
                    return (p.id, (r?.array ?? []).compactMap(Self.model))
                }
            }
            for await (id, models) in group where !models.isEmpty {
                if let i = providers.firstIndex(where: { $0.id == id }) { providers[i].models = models }
            }
        }
    }

    func loadDefaults() async {
        guard let r = try? await session.call("agents.defaults", [:]) else { return }
        defaults = AgentModelDefaults.parse(r)
    }

    /// Follows `agent.defaults`, and loads again after a failure once the link is back (a list that failed while the
    /// link was being replaced must not stay an error).
    func watch() async {
        for await e in session.events() {
            switch e.name {
            case "agent.defaults": defaults = AgentModelDefaults.parse(e.payload["defaults"])
            case "melon.reconnected", "melon.resync":
                await loadDefaults()
                if error != nil || providers.isEmpty { await load() }
            default: break
            }
        }
    }

    nonisolated private static func provider(_ j: JSON) -> Provider? {
        guard let id = j["id"]?.string else { return nil }
        return Provider(id: id, label: j["label"]?.string ?? id, available: j["available"]?.bool ?? false,
                        models: (j["models"]?.array ?? []).compactMap(model), planLimits: planLimits(j))
    }

    nonisolated private static func model(_ j: JSON) -> Model? {
        guard let id = j["id"]?.string else { return nil }
        return Model(id: id, label: AgentModelName.display(id, label: j["label"]?.string), harness: j["harness"]?.string ?? "", available: j["available"]?.bool ?? true,
                     efforts: (j["efforts"]?.array ?? []).compactMap(\.string), hidden: j["hidden"]?.bool ?? false)
    }

    /// The listed model with this id; else the listed alias of its family ("claude-opus-5-5" is "opus" in Claude's
    /// own list), so a thread's full id still finds its provider and efforts.
    func model(id: String?) -> Model? {
        guard let id, !id.isEmpty else { return nil }
        for p in providers { if let m = p.models.first(where: { $0.id == id }) { return m } }
        guard let fam = AgentModelName.family(id), id.lowercased().hasPrefix("claude-") || ["opus", "sonnet", "haiku", "fable"].contains(fam) else { return nil }
        for p in providers { if let m = p.models.first(where: { $0.id.lowercased() == fam || AgentModelName.family($0.id) == fam }) { return m } }
        return nil
    }

    /// The provider a model belongs to (by harness, else by listing).
    func provider(of modelId: String?) -> Provider? {
        guard let m = model(id: modelId) else { return nil }
        return providers.first { $0.id == m.harness } ?? providers.first { $0.models.contains(m) }
    }

    /// A readable name for a model id, even before the lists load.
    func label(for modelId: String?) -> String {
        guard let modelId, !modelId.isEmpty else { return "Default" }
        // Exactly listed: its label. A full id (a thread's) reads as itself ("Opus 5.5"), not as its alias.
        for p in providers { if let m = p.models.first(where: { $0.id == modelId }) { return m.label } }
        return AgentModelName.display(modelId)
    }

    /// Reasoning levels and whether extended thinking can be switched, as the desktop offers them per harness.
    /// `current`: the effort in use (set on another device, or a level this list doesn't name) stays offered, so the
    /// picker shows it instead of falling back to another level.
    static func caps(for model: Model?, current: String? = nil) -> (efforts: [String], thinking: Bool) {
        let known = ["low", "medium", "high", "xhigh", "max"]
        let own = (model?.efforts ?? []).filter(known.contains)
        let claude = model?.harness == "claude"
        var out: (efforts: [String], thinking: Bool)
        if own.count > 1 { out = (own, claude) }
        else if claude || model == nil { out = (["low", "medium", "high", "max"], true) }
        else { out = (["low", "medium", "high"], false) }
        if let current, !current.isEmpty, !out.efforts.contains(current) {
            let order = known.firstIndex(of: current) ?? known.count
            let at = out.efforts.firstIndex { (known.firstIndex(of: $0) ?? 0) > order } ?? out.efforts.count
            out.efforts.insert(current, at: at)
        }
        return out
    }

    static func effortTitle(_ e: String) -> String {
        switch e {
        case "xhigh": "XHigh"
        case "max": "Max"
        default: e.prefix(1).uppercased() + e.dropFirst()
        }
    }
}

/// The model menu's items: providers as sections, models as choices. Models of a provider that isn't installed are
/// shown but can't be picked here (install it on the computer).
struct AgentModelMenuItems: View {
    let catalog: AgentCatalog
    let selected: String?
    var allowUnavailable = false
    /// A running session keeps its platform (as on the desktop): only that platform's models are offered.
    var onlyProvider: String? = nil
    let pick: (AgentCatalog.Model) -> Void

    var body: some View {
        if catalog.providers.isEmpty {
            Text(catalog.loading ? "Finding models…" : (catalog.error ?? "No agents found on this computer"))
        }
        ForEach(catalog.providers.filter { onlyProvider == nil || $0.id == onlyProvider }) { p in
            Section(p.available ? p.label : "\(p.label) · Not Installed") {
                // The model in use, when the list doesn't name it (a thread's full id): shown and checked.
                if let selected, p.id == onlyProvider || catalog.provider(of: selected)?.id == p.id,
                   !p.models.contains(where: { $0.id == selected }) {
                    Label(catalog.label(for: selected), systemImage: "checkmark")
                }
                ForEach(p.models.filter { !$0.hidden || $0.id == selected }) { m in
                    Button {
                        pick(m)
                    } label: {
                        if m.id == selected { Label(m.label, systemImage: "checkmark") } else { Text(m.label) }
                    }
                    .disabled(!(p.available && m.available) && !allowUnavailable)
                }
            }
        }
    }
}

// MARK: - Attachments

/// An image or file to send with a message. Like the desktop, it is uploaded into the Space (`.melon/attachments/…`)
/// and referenced by path, so every agent — local or on a server — can read it.
struct AgentAttachment: Identifiable, Hashable {
    let id = UUID()
    var name: String
    var data: Data
    var isImage: Bool
    var thumbnail: UIImage?

    /// Uploaded base64-encoded in one message, which the server takes up to 16 MB: 11 MB of file fits.
    nonisolated static let maxBytes = 11 * 1024 * 1024
    static let maxCount = 8

    /// A photo, scaled to at most 2048 px and JPEG-encoded (a phone photo is otherwise many megabytes).
    static func image(_ image: UIImage, name: String) -> AgentAttachment? {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > 2048 ? 2048 / longest : 1
        let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let scaled = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let jpeg = scaled.jpegData(compressionQuality: 0.82) else { return nil }
        let base = (name as NSString).deletingPathExtension
        return AgentAttachment(name: (base.isEmpty ? "photo" : base) + ".jpg", data: jpeg, isImage: true,
                               thumbnail: thumb(scaled))
    }

    /// A sharp tile image: the picture's own proportions (the tile crops it), its short side at the tile's pixel size.
    static func thumb(_ image: UIImage, side: CGFloat = 64) -> UIImage {
        let px = side * 3
        let w = image.size.width * image.scale, h = image.size.height * image.scale
        guard w > 0, h > 0, min(w, h) > px else { return image }
        let k = px / min(w, h)
        return image.preparingThumbnail(of: CGSize(width: (w * k).rounded(), height: (h * k).rounded())) ?? image
    }

    static func file(at url: URL) throws -> AgentAttachment {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: url)
        guard data.count <= maxBytes else { throw AttachmentError.tooLarge(url.lastPathComponent) }
        let isImage = UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) ?? false
        if isImage, let img = UIImage(data: data), data.count > 4 * 1024 * 1024, let small = image(img, name: url.lastPathComponent) {
            return small
        }
        return AgentAttachment(name: url.lastPathComponent, data: data, isImage: isImage,
                               thumbnail: isImage ? UIImage(data: data).map { thumb($0) } : nil)
    }

    enum AttachmentError: LocalizedError {
        case tooLarge(String)
        var errorDescription: String? {
            switch self { case .tooLarge(let n): "\(n) is larger than \(AgentAttachment.maxBytes / 1024 / 1024) MB." }
        }
    }

    /// Uploads the attachments into the Space and returns the message with references the agent can open.
    static func message(_ text: String, with attachments: [AgentAttachment], session: RemoteSession, spaceId: String) async throws -> String {
        guard !attachments.isEmpty else { return text }
        var refs: [String] = []
        for a in attachments {
            let safe = a.name.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
            let path = ".melon/attachments/\(Int(Date().timeIntervalSince1970 * 1000))-\(safe)"
            _ = try await session.call("fs.upload", ["spaceId": .string(spaceId), "path": .string(path),
                                                     "dataBase64": .string(a.data.base64EncodedString())])
            refs.append(a.isImage ? "[Attached image: \(path)]" : "[Attached file: \(path)]")
        }
        let body = text.isEmpty ? (attachments.allSatisfy(\.isImage) ? "(see attached image)" : "(see attached file)") : text
        return body + "\n\n" + refs.joined(separator: "\n")
    }
}

/// The attachments waiting to go with the next message, with a way to drop each.
struct AttachmentStrip: View {
    @Binding var attachments: [AgentAttachment]

    var body: some View {
        if !attachments.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(attachments) { a in
                        ZStack(alignment: .topTrailing) {
                            Group {
                                if let t = a.thumbnail {
                                    Image(uiImage: t).resizable().scaledToFill()
                                } else {
                                    VStack(spacing: 4) {
                                        Image(systemName: "doc").font(.title3)
                                        Text(a.name).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                                    }
                                    .padding(6)
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                                    .background(.quaternary)
                                }
                            }
                            .frame(width: 64, height: 64)
                            .clipShape(.rect(cornerRadius: 12, style: .continuous))
                            Button {
                                attachments.removeAll { $0.id == a.id }
                            } label: {
                                Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, .black.opacity(0.6)).font(.body)
                            }
                            .buttonStyle(.plain)
                            .offset(x: 6, y: -6)
                            .accessibilityLabel("Remove \(a.name)")
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityLabel(a.isImage ? "Image \(a.name)" : "File \(a.name)")
                    }
                }
                .padding(.horizontal, 4)
                .padding(.top, 8)
            }
            .scrollIndicators(.hidden)
        }
    }
}

/// The + button: Photos, the camera, Files, or an image on the clipboard. Adds what was picked to `attachments`.
/// The pickers hang off a sibling of the menu and open once it has closed: presented from the menu itself, a picker
/// opened while the menu was dismissing never showed.
struct AttachButton: View {
    @Binding var attachments: [AgentAttachment]
    @Binding var error: String?
    @State private var photosShown = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var cameraShown = false
    @State private var filesShown = false

    var body: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { open { photosShown = true } }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button("Take Photo", systemImage: "camera") { open { cameraShown = true } }
            }
            Button("Choose File", systemImage: "folder") { open { filesShown = true } }
            if UIPasteboard.general.hasImages {
                Button("Paste Image", systemImage: "doc.on.clipboard") {
                    Self.add(images: UIPasteboard.general.images ?? [], to: $attachments, error: $error)
                }
            }
        } label: {
            Image(systemName: "plus").font(.system(size: 18, weight: .regular))
                .foregroundStyle(.primary)
                .frame(width: 40, height: 40)
                .background(Color.primary.opacity(0.08), in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Attach images or files")
        .background {
            Color.clear
                .photosPicker(isPresented: $photosShown, selection: $photoItems, maxSelectionCount: AgentAttachment.maxCount, matching: .images)
                .fileImporter(isPresented: $filesShown, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                    switch result {
                    case .success(let urls):
                        for url in urls {
                            do { add(try AgentAttachment.file(at: url)) } catch { self.error = error.localizedDescription }
                        }
                    case .failure(let e):
                        error = e.localizedDescription
                    }
                }
                .fullScreenCover(isPresented: $cameraShown) {
                    CameraPicker { image in
                        if let image, let a = AgentAttachment.image(image, name: "photo") { add(a) }
                    }
                    .ignoresSafeArea()
                }
        }
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { await addPhotos(items) }
        }
    }

    /// After the menu has gone away.
    private func open(_ show: @escaping () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: show)
    }

    private func add(_ a: AgentAttachment) {
        guard attachments.count < AgentAttachment.maxCount else {
            error = "Up to \(AgentAttachment.maxCount) attachments per message."
            return
        }
        attachments.append(a)
    }

    /// Pasted images (the prompt field's Paste, or Paste Image here).
    static func add(images: [UIImage], to attachments: Binding<[AgentAttachment]>, error: Binding<String?>) {
        for (i, img) in images.enumerated() {
            guard attachments.wrappedValue.count < AgentAttachment.maxCount else {
                error.wrappedValue = "Up to \(AgentAttachment.maxCount) attachments per message."
                return
            }
            guard let a = AgentAttachment.image(img, name: "pasted-\(attachments.wrappedValue.count + 1 + i)") else {
                error.wrappedValue = "Couldn't read the pasted image."
                continue
            }
            attachments.wrappedValue.append(a)
        }
    }

    private func addPhotos(_ items: [PhotosPickerItem]) async {
        for (i, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self), let img = UIImage(data: data),
                  let a = AgentAttachment.image(img, name: "photo-\(i + 1)") else {
                error = "Couldn't read that photo."
                continue
            }
            add(a)
        }
    }
}

/// The system camera, for one photo.
private struct CameraPicker: UIViewControllerRepresentable {
    var done: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = .camera
        p.delegate = context.coordinator
        return p
    }

    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(done: @escaping (UIImage?) -> Void) { self.done = done }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done(info[.originalImage] as? UIImage)
            picker.dismiss(animated: true)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            done(nil)
            picker.dismiss(animated: true)
        }
    }
}
