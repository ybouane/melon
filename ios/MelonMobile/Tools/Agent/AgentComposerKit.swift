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
    }

    private(set) var providers: [Provider] = []
    private(set) var loading = false
    private(set) var error: String?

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

    nonisolated private static func provider(_ j: JSON) -> Provider? {
        guard let id = j["id"]?.string else { return nil }
        return Provider(id: id, label: j["label"]?.string ?? id, available: j["available"]?.bool ?? false,
                        models: (j["models"]?.array ?? []).compactMap(model))
    }

    nonisolated private static func model(_ j: JSON) -> Model? {
        guard let id = j["id"]?.string else { return nil }
        return Model(id: id, label: j["label"]?.string ?? id, harness: j["harness"]?.string ?? "", available: j["available"]?.bool ?? true,
                     efforts: (j["efforts"]?.array ?? []).compactMap(\.string), hidden: j["hidden"]?.bool ?? false)
    }

    func model(id: String?) -> Model? {
        guard let id else { return nil }
        for p in providers { if let m = p.models.first(where: { $0.id == id }) { return m } }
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
        return model(id: modelId)?.label ?? Self.pretty(modelId)
    }

    static func pretty(_ id: String) -> String {
        id.replacingOccurrences(of: "claude-", with: "")
            .split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }

    /// Reasoning levels and whether extended thinking can be switched, as the desktop offers them per harness.
    static func caps(for model: Model?) -> (efforts: [String], thinking: Bool) {
        let known = ["low", "medium", "high", "xhigh", "max"]
        let own = (model?.efforts ?? []).filter(known.contains)
        let claude = model?.harness == "claude"
        if own.count > 1 { return (own, claude) }
        if claude || model == nil { return (["low", "medium", "high", "max"], true) }
        return (["low", "medium", "high"], false)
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

    static let maxBytes = 20 * 1024 * 1024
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
                               thumbnail: scaled.preparingThumbnail(of: CGSize(width: 120, height: 120)) ?? scaled)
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
                               thumbnail: isImage ? UIImage(data: data)?.preparingThumbnail(of: CGSize(width: 120, height: 120)) : nil)
    }

    enum AttachmentError: LocalizedError {
        case tooLarge(String)
        var errorDescription: String? {
            switch self { case .tooLarge(let n): "\(n) is larger than 20 MB." }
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

/// The paperclip: Photos, the camera, or Files. Adds what was picked to `attachments`.
struct AttachButton: View {
    @Binding var attachments: [AgentAttachment]
    @Binding var error: String?
    @State private var photosShown = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var cameraShown = false
    @State private var filesShown = false

    var body: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { photosShown = true }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button("Take Photo", systemImage: "camera") { cameraShown = true }
            }
            Button("Choose File", systemImage: "folder") { filesShown = true }
        } label: {
            Image(systemName: "plus").font(.body.weight(.semibold)).frame(width: 46, height: 46)
        }
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel("Attach images or files")
        .photosPicker(isPresented: $photosShown, selection: $photoItems, maxSelectionCount: AgentAttachment.maxCount, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { await addPhotos(items) }
        }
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

    private func add(_ a: AgentAttachment) {
        guard attachments.count < AgentAttachment.maxCount else {
            error = "Up to \(AgentAttachment.maxCount) attachments per message."
            return
        }
        attachments.append(a)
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
