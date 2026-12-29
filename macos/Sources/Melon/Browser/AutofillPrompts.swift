import AppKit

/// Shell side of Chrome's address/card autofill. Chrome's AddressBubblesController / SaveCardBubbleController
/// (in the engine) own detection, storage (encrypted card DB via the Keychain-backed OSCrypt key),
/// merging/updating and chrome://settings/addresses|payments; Mode B has no toolbar to anchor Chrome's
/// bubbles to, so this presents the same prompts as a native card and relays the answer.
@MainActor
final class AutofillPromptController {
    static let shared = AutofillPromptController()
    private weak var card: PromptCard?
    private var hostView: (() -> TabHostView?)?

    func install(hostView: @escaping () -> TabHostView?) {
        self.hostView = hostView
        guard let engine = EngineBridge.shared.engine else { return }
        engine.setAutofillPromptObserver? { [weak self] id, kind, details in
            DispatchQueue.main.async { self?.show(id, kind: kind, details: details) }
        }
        engine.setAutofillPromptCanceledObserver? { [weak self] id in
            DispatchQueue.main.async { if let c = self?.card, c.promptId == id { c.dismissCard() } }
        }
    }

    private func str(_ d: [String: Any], _ k: String) -> String { (d[k] as? String) ?? "" }

    private func show(_ id: String, kind: String, details d: [String: Any]) {
        guard let host = hostView?() else {
            EngineBridge.shared.engine?.respondToAutofillPrompt?(id, action: "decline", values: nil); return
        }
        card?.dismissCard()
        let reply: (String, [String: Any]) -> Void = { action, values in
            EngineBridge.shared.engine?.respondToAutofillPrompt?(id, action: action, values: values.isEmpty ? nil : values)
        }
        let primary = str(d, "ok").isEmpty ? t("Save") : str(d, "ok")
        let secondary = str(d, "cancel").isEmpty ? t("No thanks") : str(d, "cancel")
        let c: PromptCard
        switch kind {
        case "card-save":
            var fields: [PromptCard.Field] = []
            if (d["requestName"] as? Bool) == true { fields.append(.init(id: "name", placeholder: t("Name on card"), value: str(d, "holder"))) }
            if (d["requestExpiry"] as? Bool) == true {
                fields.append(.init(id: "month", placeholder: t("Expiry month (MM)"), value: ""))
                fields.append(.init(id: "year", placeholder: t("Expiry year (YYYY)"), value: ""))
            }
            c = PromptCard(promptId: id, symbol: "creditcard.fill", title: str(d, "title"),
                           lines: [str(d, "summary") + (str(d, "expiry").isEmpty ? "" : " · " + str(d, "expiry")), str(d, "body")],
                           fields: fields, primary: primary, secondary: secondary, onChoice: reply)
        case "iban-save":
            c = PromptCard(promptId: id, symbol: "banknote.fill", title: str(d, "title"),
                           lines: [str(d, "summary"), str(d, "body")],
                           fields: [.init(id: "nickname", placeholder: t("Nickname (optional)"), value: "")],
                           primary: primary, secondary: secondary, onChoice: reply)
        case "address-update":
            c = PromptCard(promptId: id, symbol: "location.fill", title: str(d, "title"),
                           lines: [str(d, "summary"), str(d, "footer")], primary: primary, secondary: secondary, onChoice: reply)
        default:  // address-save
            c = PromptCard(promptId: id, symbol: "location.fill", title: str(d, "title"),
                           lines: [str(d, "body"), str(d, "summary"), str(d, "footer")],
                           primary: primary, secondary: secondary, onChoice: reply)
        }
        host.showCard(c)
        card = c
    }
}
