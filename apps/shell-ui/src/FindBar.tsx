import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";

interface Props {
  matches: number;
  active: number;
  search(text: string, forward: boolean): void;
  close(): void;
  /** Where the bar sits: 18 px in from the page's top right corner, as on macOS. */
  at?: { top: number; right: number };
}

/** Find in page: the macOS bar's controls, drawn above the page. */
export const FindBar = forwardRef<HTMLDivElement, Props>(function FindBar({ matches, active, search, close, at }, ref) {
  const [text, setText] = useState("");
  return (
    <div ref={ref} className="findbar" role="search" style={at}>
      <Icon name="magnifyingglass" size={13} weight="medium" />
      <input
        autoFocus
        value={text}
        placeholder="Find on page"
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
        {text && matches === 0 ? "No matches" : ""}
      </span>
      <button aria-label="Previous match" onClick={() => search(text, false)}>
        <Icon name="chevron.up" size={12} weight="semibold" />
      </button>
      <button aria-label="Next match" onClick={() => search(text, true)}>
        <Icon name="chevron.down" size={12} weight="semibold" />
      </button>
      <button aria-label="Close find bar" onClick={close}>
        <Icon name="xmark" size={12} />
      </button>
    </div>
  );
});
