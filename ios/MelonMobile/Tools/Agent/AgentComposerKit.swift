import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import MelonKit

// MARK: - Model menu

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
            Text(catalog.loading ? L("Finding models…") : (catalog.error ?? L("No agents found on this computer")))
        }
        ForEach(catalog.providers.filter { onlyProvider == nil || $0.id == onlyProvider }) { p in
            Section(p.available ? p.label : L("{label} · Not Installed", ["label": p.label])) {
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

/// Making an attachment from a photo or a file (the upload itself is AgentAttachment.swift).
extension AgentAttachment {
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
                            .accessibilityLabel(L("Remove {name}", ["name": a.name]))
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityLabel(a.isImage ? L("Image {name}", ["name": a.name]) : L("File {name}", ["name": a.name]))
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
            Button(L("Photo Library"), systemImage: "photo.on.rectangle") { open { photosShown = true } }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button(L("Take Photo"), systemImage: "camera") { open { cameraShown = true } }
            }
            Button(L("Choose File"), systemImage: "folder") { open { filesShown = true } }
            if UIPasteboard.general.hasImages {
                Button(L("Paste Image"), systemImage: "doc.on.clipboard") {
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
        .accessibilityLabel(L("Attach images or files"))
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
            error = L("Up to {maxCount} attachments per message.", ["maxCount": AgentAttachment.maxCount])
            return
        }
        attachments.append(a)
    }

    /// Pasted images (the prompt field's Paste, or Paste Image here).
    static func add(images: [UIImage], to attachments: Binding<[AgentAttachment]>, error: Binding<String?>) {
        for (i, img) in images.enumerated() {
            guard attachments.wrappedValue.count < AgentAttachment.maxCount else {
                error.wrappedValue = L("Up to {maxCount} attachments per message.", ["maxCount": AgentAttachment.maxCount])
                return
            }
            guard let a = AgentAttachment.image(img, name: "pasted-\(attachments.wrappedValue.count + 1 + i)") else {
                error.wrappedValue = L("Couldn't read the pasted image.")
                continue
            }
            attachments.wrappedValue.append(a)
        }
    }

    private func addPhotos(_ items: [PhotosPickerItem]) async {
        for (i, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self), let img = UIImage(data: data),
                  let a = AgentAttachment.image(img, name: "photo-\(i + 1)") else {
                error = L("Couldn't read that photo.")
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
