import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";

interface Props {
  matches: number;
  active: number;
  search(text: string, forward: boolean): void;
  close(): void;
}

/** Find in page: the macOS bar's controls, drawn above the page. */
export const FindBar = forwardRef<HTMLDivElement, Props>(function FindBar({ matches, active, search, close }, ref) {
  const [text, setText] = useState("");
  return (
    <div ref={ref} className="findbar" role="search">
      <Icon name="magnifyingglass" size={15} />
      <input
        autoFocus
        value={text}
        placeholder="Find in page"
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
      <span className="count">{text && matches >= 0 ? (matches === 0 ? "No matches" : `${active} of ${matches}`) : ""}</span>
      <button aria-label="Previous match" onClick={() => search(text, false)}>
        <Icon name="chevron.up" size={14} />
      </button>
      <button aria-label="Next match" onClick={() => search(text, true)}>
        <Icon name="chevron.down" size={14} />
      </button>
      <button aria-label="Close" onClick={close}>
        <Icon name="xmark" size={13} />
      </button>
    </div>
  );
});
