import SwiftUI
import MelonKit

struct ReaderView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var article: ReaderArticle?
    @State private var loading = true
    @AppStorage("reader.fontScale") private var fontScale = 1.0
    @AppStorage("reader.serif") private var serif = true

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView()
                } else if let article {
                    ScrollView {
                        content(article)
                            .padding(.horizontal, 22)
                            .padding(.vertical, 20)
                            .frame(maxWidth: 680)
                            .frame(maxWidth: .infinity)
                    }
                } else {
                    ContentUnavailableView(L("Reader Unavailable"), systemImage: "doc.plaintext",
                                           description: Text(L("Melon couldn't find an article on this page.")))
                }
            }
            .navigationTitle(article?.site ?? L("Reader"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button(L("Done")) { dismiss() } }
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Button(L("Larger Text"), systemImage: "textformat.size.larger") { fontScale = min(1.8, fontScale + 0.1) }
                        Button(L("Smaller Text"), systemImage: "textformat.size.smaller") { fontScale = max(0.8, fontScale - 0.1) }
                        Toggle(L("Serif"), systemImage: "textformat", isOn: $serif)
                    } label: { Image(systemName: "textformat.size") }
                    .accessibilityLabel(L("Text options"))
                }
            }
        }
        .task { await extract() }
    }

    private func extract() async {
        guard let page = model.currentPage else { loading = false; return }
        article = ReaderArticle(js: await page.evaluate(ReaderArticle.script))
        loading = false
    }

    private var bodyFont: Font {
        .system(size: 18 * fontScale, design: serif ? .serif : .default)
    }

    @ViewBuilder private func content(_ a: ReaderArticle) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(a.title)
                .font(.system(size: 28 * fontScale, weight: .bold, design: serif ? .serif : .default))
            if let by = a.byline { Text(by).font(.subheadline).foregroundStyle(.secondary) }
            Divider().padding(.vertical, 4)
            ForEach(Array(a.blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let s, let level):
                    Text(s).font(.system(size: (level <= 2 ? 22 : 19) * fontScale, weight: .semibold, design: serif ? .serif : .default))
                        .padding(.top, 6)
                        .accessibilityAddTraits(.isHeader)
                case .paragraph(let s):
                    Text(s).font(bodyFont).lineSpacing(5)
                case .quote(let s):
                    Text(s).font(bodyFont.italic()).foregroundStyle(.secondary)
                        .padding(.leading, 14)
                        .overlay(alignment: .leading) { Capsule().fill(.tint).frame(width: 3) }
                case .listItem(let s):
                    HStack(alignment: .firstTextBaseline, spacing: 8) { Text("•"); Text(s) }.font(bodyFont)
                case .code(let s):
                    ScrollView(.horizontal) {
                        Text(s).font(.system(size: 14 * fontScale, design: .monospaced)).padding(12)
                    }
                    .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 10))
                case .image(let url, let alt):
                    AsyncImage(url: url) { img in img.resizable().scaledToFit() } placeholder: { Color.secondary.opacity(0.1).frame(height: 160) }
                        .clipShape(.rect(cornerRadius: 10))
                        .accessibilityLabel(alt.isEmpty ? L("Image") : alt)
                }
            }
        }
        .textSelection(.enabled)
    }
}
