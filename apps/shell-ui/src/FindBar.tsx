import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";
import { t } from "@melon/i18n";

interface Props {
  matches: number;
  active: number;
  search(text: string, forward: boolean): void;
  close(): void;
  /** Where the bar sits: 10 below the page's top and 18 in from its right, as on macOS. */
  at?: { top: number; right: number };
}

/** Find in page: the macOS bar's controls, drawn above the page. */
export const FindBar = forwardRef<HTMLDivElement, Props>(function FindBar({ matches, active, search, close, at }, ref) {
  const [text, setText] = useState("");
  return (
    <div ref={ref} className="findbar glass" role="search" style={at}>
      <Icon name="magnifyingglass" size={12} weight="medium" />
      <input
        autoFocus
        value={text}
        placeholder={t("Find on page")}
        onChange={(e) => {
          setText(e.target.value);
          search(e.target.value, true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            search(text, !e.shiftKey);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      {/* macOS shows no count; a search that finds nothing is still said, for screen readers. */}
      <span className="count" aria-live="polite">
        {text && matches === 0 ? t("No matches") : ""}
      </span>
      <button aria-label={t("Previous match")} onClick={() => search(text, false)}>
        <Icon name="chevron.up" size={11} weight="semibold" />
      </button>
      <button aria-label={t("Next match")} onClick={() => search(text, true)}>
        <Icon name="chevron.down" size={11} weight="semibold" />
      </button>
      <button aria-label={t("Close find bar")} onClick={close}>
        <Icon name="xmark" size={11} weight="semibold" />
      </button>
    </div>
  );
});
