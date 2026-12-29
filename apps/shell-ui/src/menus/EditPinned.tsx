import type { Tab } from "@melon/shell-model";
import { forwardRef, useState } from "react";
import { AlertDialog } from "../Prompts.js";
import { t } from "@melon/i18n";

/** A question with a destructive answer, as macOS's NSAlert sheets (Clear History). */
export const ConfirmDialog = forwardRef<
  HTMLDivElement,
  { title: string; message: string; action: string; confirm(): void; close(): void }
>(function ConfirmDialog({ title, message, action, confirm, close }, ref) {
  return (
    <AlertDialog
      ref={ref}
      title={title}
      message={message}
      buttons={[
        { label: action, destructive: true, run: confirm },
        { label: t("Cancel"), run: close },
      ]}
    />
  );
});

/**
 * Edit Pinned Page (macOS SidebarView.editPinnedPage): the address a pinned tab goes back to, and its name. An empty
 * name gives it back the page's title.
 */
export const EditPinned = forwardRef<HTMLFormElement, { tab: Tab; save(url: string, name: string): void; close(): void }>(
  function EditPinned({ tab, save, close }, ref) {
    const [name, setName] = useState(tab.name ?? "");
    const [url, setUrl] = useState(tab.home ?? tab.url);
    return (
      <form
        ref={ref}
        className="edit-pinned panel-glass"
        role="dialog"
        aria-label={t("Edit Pinned Page")}
        onKeyDown={(e) => e.key === "Escape" && close()}
        onSubmit={(e) => {
          e.preventDefault();
          const typed = url.trim();
          if (!typed) return;
          save(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`, name.trim());
        }}
      >
        <h2>{t("Edit Pinned Page")}</h2>
        <p>{t("The page this pinned tab goes back to. Leave the name empty to use the page's title.")}</p>
        <input value={name} placeholder={tab.title || t("Name")} aria-label={t("Name")} spellCheck={false} onChange={(e) => setName(e.target.value)} />
        <input value={url} placeholder="URL" aria-label="URL" spellCheck={false} autoFocus onChange={(e) => setUrl(e.target.value)} />
        <div className="buttons">
          <button type="button" onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="default">{t("Save")}</button>
        </div>
      </form>
    );
  },
);
