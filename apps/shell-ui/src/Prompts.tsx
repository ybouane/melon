import type { AutofillDetails, Host } from "@melon/bridge";
import { forwardRef, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { Icon } from "./icons.js";
import "./prompts.css";
import { onLinux } from "./os";
import { answerExtensionAsk, pendingExtensionAsks, SYNC_EXTENSION_EVENT, type SyncedExtensionAsk } from "./syncExtras.js";
import { t as tr } from "@melon/i18n";

/**
 * The questions the engine and the browser ask in a card or an alert, as macOS asks them:
 *  - Chrome's autofill save offers (card, IBAN, address; Browser/AutofillPrompts.swift + PromptCard.swift),
 *  - a page that never answers "Leave site?" (PageCloser.watch), unsaved changes in an editor tab (TabModel.requestCloseTab),
 *  - Notifications turned off in the OS (PermissionPrompt.checkSystemNotifications),
 *  - Install from ID / URL… and the question before an extension is installed or removed (ExtensionsUI.installFromStore,
 *    ExtensionPrompts).
 */

/** An NSAlert: a title, a message, and buttons in the order macOS lists them (the first is the default, drawn rightmost). */
export const AlertDialog = forwardRef<
  HTMLDivElement,
  {
    title: string;
    message?: string;
    icon?: string;
    buttons: { label: string; destructive?: boolean; run(): void }[];
    /** The field of an alert with an accessory text field (Install from ID / URL). */
    field?: { value: string; placeholder: string; set(value: string): void };
    /** No default button: Return doesn't accept, and the last button (Cancel) has the focus. */
    careful?: boolean;
  }
>(function AlertDialog({ title, message, icon, buttons, field, careful }, ref) {
  const last = buttons[buttons.length - 1];
  // macOS 26: the app icon above the text; two buttons sit side by side (the default one rightmost), three or more stack
  // with the default on top.
  const row = buttons.length <= 2;
  const shown = row ? [...buttons].reverse() : buttons;
  return (
    <form
      ref={ref as Ref<HTMLFormElement>}
      className="ssh-alert ns-alert"
      role="alertdialog"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        if (!careful) buttons[0]?.run();
      }}
      onKeyDown={(e) => e.key === "Escape" && last?.run()}
    >
      <img className="ns-alert-icon" src={icon || "appicon.png"} width={56} height={56} alt="" draggable={false} />
      <strong>{title}</strong>
      {message && <p className="alert-message">{message}</p>}
      {field && (
        <input value={field.value} placeholder={field.placeholder} aria-label={field.placeholder} spellCheck={false} autoFocus onChange={(e) => field.set(e.target.value)} />
      )}
      <div className={row ? "ssh-alert-buttons" : "ssh-alert-buttons stacked"}>
        {shown.map((b) => {
          const isDefault = !careful && b === buttons[0];
          return (
            <button
              key={b.label}
              type={isDefault ? "submit" : "button"}
              className={isDefault ? (b.destructive ? "default destructive" : "default") : undefined}
              autoFocus={(careful ? b === last : isDefault) && !field}
              onClick={isDefault ? undefined : b.run}
            >
              {b.label}
            </button>
          );
        })}
      </div>
    </form>
  );
});

type Offer = { id: string; page: string; kind: string; details: AutofillDetails };

/** PromptCard: Chrome's save offer as a glass card, with the fields it asked for. The answer goes back to Chrome. */
export const AutofillCard = forwardRef<HTMLDivElement, { offer: Offer; style?: CSSProperties; respond(action: "accept" | "decline", values: Record<string, string>): void }>(
  function AutofillCard({ offer, style, respond }, ref) {
    const d = offer.details;
    const [values, setValues] = useState<Record<string, string>>({ name: d.holder ?? "", month: "", year: "", nickname: "" });
    const fields: { id: string; placeholder: string }[] = [];
    let symbol: "location.fill" | "creditcard.fill" | "banknote.fill" = "location.fill";
    let lines: string[];
    if (offer.kind === "card-save") {
      symbol = "creditcard.fill";
      if (d.requestName) fields.push({ id: "name", placeholder: tr("Name on card") });
      if (d.requestExpiry) fields.push({ id: "month", placeholder: tr("Expiry month (MM)") }, { id: "year", placeholder: tr("Expiry year (YYYY)") });
      lines = [(d.summary ?? "") + (d.expiry ? ` · ${d.expiry}` : ""), d.body ?? ""];
    } else if (offer.kind === "iban-save") {
      symbol = "banknote.fill";
      fields.push({ id: "nickname", placeholder: tr("Nickname (optional)") });
      lines = [d.summary ?? "", d.body ?? ""];
    } else if (offer.kind === "address-update") lines = [d.summary ?? "", d.footer ?? ""];
    else lines = [d.body ?? "", d.summary ?? "", d.footer ?? ""];
    const used = Object.fromEntries(fields.map((f) => [f.id, values[f.id] ?? ""]));
    // PromptCard's own clock: two minutes, then the offer is declined.
    const answered = useRef(false);
    const answer = useCallback(
      (action: "accept" | "decline") => {
        if (answered.current) return;
        answered.current = true;
        respond(action, action === "accept" ? used : {});
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [respond, JSON.stringify(used)],
    );
    useEffect(() => {
      const t = setTimeout(() => answer("decline"), 120_000);
      return () => clearTimeout(t);
    }, [answer]);
    return (
      <div ref={ref} className="prompt-card card-glass autofill" role="dialog" aria-label={d.title} tabIndex={-1} style={style} onKeyDown={(e) => e.key === "Escape" && answer("decline")}>
        <div className="head">
          <Icon name={symbol} size={15} weight="semibold" />
          <span className="title">{d.title}</span>
        </div>
        {lines
          .filter((l) => l)
          .map((l, i) => (
            <p key={i} className="sub wrap">
              {l}
            </p>
          ))}
        {fields.map((f, i) => (
          <input
            key={f.id}
            value={values[f.id] ?? ""}
            placeholder={f.placeholder}
            aria-label={f.placeholder}
            spellCheck={false}
            autoFocus={i === 0}
            onChange={(e) => setValues((v) => ({ ...v, [f.id]: e.target.value }))}
            onKeyDown={(e) => e.key === "Enter" && answer("accept")}
          />
        ))}
        <div className="buttons">
          <button className="primary" autoFocus={fields.length === 0} onClick={() => answer("accept")}>
            {d.ok || tr("Save")}
          </button>
          <button onClick={() => answer("decline")}>{d.cancel || tr("No thanks")}</button>
        </div>
      </div>
    );
  },
);

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin.replace(/^https?:\/\//, "");
  }
};

/** An extension about to be installed or removed (its name, what it can do): the engine waits for the answer. */
type Ask = { request: string; kind: "install" | "remove"; name?: string; icon?: string; warnings?: string[] };

export interface Prompts {
  /** A card or an alert is up and takes the overlay. */
  active: boolean;
  /** The card, to be placed in the window (the caller's overlay ref goes on it). */
  render(ref: Ref<HTMLDivElement>, cardStyle: CSSProperties | undefined): ReactNode;
  /** A site was just allowed notifications: say so if the OS shows none. */
  checkNotifications(origin: string): void;
  /** Install from ID / URL… */
  askInstall(page: string): void;
}

export function usePrompts(
  host: Host,
  activePage: string | undefined,
  /** An editor tab with unsaved changes was asked to close: `discard` is its id until the person answers. */
  discard: { id: string; yes(): void; no(): void } | null,
): Prompts {
  const [offers, setOffers] = useState<Offer[]>([]);
  const [hung, setHung] = useState<{ page: string; title: string }[]>([]);
  const [notify, setNotify] = useState<string | null>(null);
  const notifyFor = useRef("");
  const [install, setInstall] = useState<{ page: string; text: string } | null>(null);
  const [asks, setAsks] = useState<Ask[]>([]);
  const [installError, setInstallError] = useState<string | null>(null);
  // Extensions another device added: installed only once the person here says so.
  const [synced, setSynced] = useState<SyncedExtensionAsk[]>(pendingExtensionAsks);
  useEffect(() => {
    const read = () => setSynced(pendingExtensionAsks());
    window.addEventListener(SYNC_EXTENSION_EVENT, read);
    return () => window.removeEventListener(SYNC_EXTENSION_EVENT, read);
  }, []);
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type === "autofill.prompt") setOffers((all) => [...all.filter((o) => o.id !== e.id), { id: e.id, page: e.page, kind: e.kind, details: e.details }]);
        else if (e.type === "autofill.canceled") setOffers((all) => all.filter((o) => o.id !== e.id));
        else if (e.type === "page.closeTimeout") setHung((all) => [...all.filter((h) => h.page !== e.page), { page: e.page, title: e.title }]);
        else if (e.type === "page.closed") setHung((all) => all.filter((h) => h.page !== e.page));
        else if (e.type === "os.notifications" && e.off && notifyFor.current) setNotify(notifyFor.current);
        else if (e.type === "extension.confirm") setAsks((all) => [...all, e]);
        else if (e.type === "extension.installed" && e.error) setInstallError(e.error);
      }),
    [host],
  );
  // The test hook (macOS --melon-test-autofill and friends): `--melon-test-prompts=<kind>` shows one by hand.
  const [testDiscard, setTestDiscard] = useState(false);
  useEffect(() => {
    const launch = (e: Event) => {
      const args = (e as CustomEvent<readonly string[]>).detail ?? [];
      const at = args.findIndex((a) => a.startsWith("--melon-test-prompts"));
      const kind = at < 0 ? undefined : args[at]!.includes("=") ? args[at]!.split("=")[1] : args[at + 1];
      if (!kind) return;
      const later = (fn: () => void) => setTimeout(fn, 3000);
      const summary = { title: "", ok: "", cancel: "" };
      if (kind === "card")
        later(() => setOffers([{ id: "t", page: "*", kind: "card-save", details: { ...summary, title: tr("Save card?"), body: tr("This card will be saved to this device."), summary: tr("Visa ····1111"), expiry: "12/2030", requestName: true, requestExpiry: true, ok: "Save", cancel: "No thanks" } }]));
      if (kind === "iban")
        later(() => setOffers([{ id: "t", page: "*", kind: "iban-save", details: { title: tr("Save IBAN?"), body: tr("You can use it to fill forms on this device."), summary: tr("DE89 3704 0044 0532 0130 00"), ok: "Save", cancel: "No thanks" } }]));
      if (kind === "address")
        later(() => setOffers([{ id: "t", page: "*", kind: "address-save", details: { title: tr("Save address?"), body: tr("This address will be saved to this device."), summary: tr("Jane Doe\n1 Main St\nSpringfield, IL 62701"), footer: tr("You can manage addresses in Settings."), ok: "Save", cancel: "No thanks" } }]));
      if (kind === "hung") later(() => setHung([{ page: "t", title: tr("Slow page") }]));
      if (kind === "notify") later(() => setNotify("https://example.com"));
      if (kind === "install") later(() => setInstall({ page: "t", text: "" }));
      if (kind === "review") later(() => setAsks([{ request: "t", kind: "install", name: "Test Extension", warnings: ["Read and change all your data on all websites", "Display notifications"] }]));
      if (kind === "error") later(() => setInstallError("Couldn't download the extension (network error -105)."));
      if (kind === "discard") later(() => setTestDiscard(true));
    };
    window.addEventListener("melon:launch", launch);
    return () => window.removeEventListener("melon:launch", launch);
  }, []);
  discard = discard ?? (testDiscard ? { id: "t", yes: () => setTestDiscard(false), no: () => setTestDiscard(false) } : null);
  const offer = offers.find((o) => o.page === activePage || o.page === "*");
  const answerHung = (action: "page.closeAnyway" | "page.closeWait" | "page.closeCancel") => {
    const h = hung[0];
    if (!h) return;
    host.send({ type: action, page: h.page });
    setHung((all) => all.filter((x) => x.page !== h.page));
  };
  const ask = asks[0];
  const answer = (accept: boolean) => {
    if (!ask) return;
    host.send({ type: "extension.confirm.respond", request: ask.request, accept });
    setAsks((all) => all.filter((a) => a.request !== ask.request));
  };
  const fromSync = synced[0];
  const answerSync = (accept: boolean) => {
    if (!fromSync) return;
    answerExtensionAsk(host, fromSync, accept);
    setSynced(pendingExtensionAsks());
  };
  const active = !!(offer || hung.length || notify || install || installError || ask || fromSync || discard);
  return {
    active,
    checkNotifications(origin) {
      notifyFor.current = origin;
      host.send({ type: "os.notifications", action: "check" });
    },
    askInstall: (page) => setInstall({ page, text: "" }),
    render(ref, style) {
      // The most pressing question first: a page that holds the window shut, then what the person asked for.
      if (hung.length)
        return (
          <AlertDialog
            ref={ref}
            title={tr("“{value}” isn’t responding", { value: hung[0]!.title || tr("This page") })}
            message={tr("Melon is waiting for this page before it can close. You can close it anyway; changes on the page may be lost.")}
            buttons={[
              { label: tr("Close Anyway"), run: () => answerHung("page.closeAnyway") },
              { label: tr("Wait"), run: () => answerHung("page.closeWait") },
              { label: tr("Cancel"), run: () => answerHung("page.closeCancel") },
            ]}
          />
        );
      if (discard)
        return (
          <AlertDialog
            ref={ref}
            title={tr("Discard unsaved changes?")}
            message={tr("This file has changes that haven't been saved. Closing will lose them.")}
            buttons={[
              { label: tr("Discard"), run: discard.yes },
              { label: tr("Cancel"), run: discard.no },
            ]}
          />
        );
      if (install)
        return (
          <AlertDialog
            ref={ref}
            title={tr("Install from Chrome Web Store")}
            message={tr("Paste a Web Store URL or extension ID. Melon downloads the extension and installs it.")}
            field={{ value: install.text, placeholder: "https://chromewebstore.google.com/detail/…  or  id", set: (text) => setInstall({ ...install, text }) }}
            buttons={[
              {
                label: tr("Install"),
                run: () => {
                  if (install.text.trim()) host.send({ type: "extension.install", page: install.page, input: install.text.trim() });
                  setInstall(null);
                },
              },
              { label: tr("Cancel"), run: () => setInstall(null) },
            ]}
          />
        );
      if (ask)
        return (
          <AlertDialog
            key={ask.request}
            ref={ref}
            careful
            title={ask.kind === "remove" ? tr("Remove “{value}”?", { value: ask.name || tr("this extension") }) : tr("Add “{value}” to Melon?", { value: ask.name || tr("this extension") })}
            message={
              ask.kind === "remove" ? tr("The extension and its data are removed from this profile.") : ask.warnings?.length ? tr("It can:\n\n• {value}", { value: ask.warnings.join("\n• ") }) : tr("It doesn't ask for any special permissions.")
            }
            icon={ask.icon || undefined}
            buttons={[
              { label: ask.kind === "remove" ? tr("Remove") : tr("Add extension"), run: () => answer(true) },
              { label: tr("Cancel"), run: () => answer(false) },
            ]}
          />
        );
      if (fromSync)
        return (
          <AlertDialog
            key={`${fromSync.profile}:${fromSync.id}`}
            ref={ref}
            careful
            title={tr("Add “{name}” to Melon?", { name: fromSync.name })}
            message={tr("It was added on another of your devices. Add it here only if you recognise it.")}
            buttons={[
              { label: tr("Add extension"), run: () => answerSync(true) },
              { label: tr("Don't Add"), run: () => answerSync(false) },
            ]}
          />
        );
      if (installError)
        return <AlertDialog ref={ref} title={tr("Couldn't install extension")} message={installError} buttons={[{ label: tr("OK"), run: () => setInstallError(null) }]} />;
      if (notify)
        return (
          <AlertDialog
            ref={ref}
            title={tr("Notifications are off for Melon")}
            message={tr(onLinux ? "{site} can send notifications now, but your desktop won't show any from Melon until you turn them on in its notification settings." : "{site} can send notifications now, but Windows won't show any from Melon until you turn them on in Settings ▸ System ▸ Notifications.", { site: hostOf(notify) })}
            buttons={[
              {
                label: tr("Open Settings"),
                run: () => {
                  host.send({ type: "os.notifications", action: "open" });
                  setNotify(null);
                },
              },
              { label: tr("Not Now"), run: () => setNotify(null) },
            ]}
          />
        );
      if (offer)
        return (
          <AutofillCard
            ref={ref}
            offer={offer}
            style={style}
            respond={(action, values) => {
              host.send({ type: "autofill.respond", id: offer.id, action, ...(Object.keys(values).length ? { values } : {}) });
              setOffers((all) => all.filter((o) => o.id !== offer.id));
            }}
          />
        );
      return null;
    },
  };
}
