import { useCallback, useState, type ReactNode } from "react";
import { Segmented } from "@melon/ui";
import { HIDE_MODES, parseHideMode, type HideMode } from "./hideRegions.js";
import { Section } from "./studioUi.js";
import { t } from "@melon/i18n";

const KEY = "melon.studio.hideMode";

/** How hidden areas look (remembered between captures). */
export function useHideMode(): [HideMode, (m: HideMode) => void] {
  const [mode, setMode] = useState<HideMode>(() => {
    try {
      return parseHideMode(localStorage.getItem(KEY));
    } catch {
      return "blur";
    }
  });
  const set = useCallback((m: HideMode) => {
    setMode(m);
    try {
      localStorage.setItem(KEY, m);
    } catch {
      /* private mode: just this session */
    }
  }, []);
  return [mode, set];
}

/** The inspector's "Hide" section: the look, and whatever the pane adds (the list of hidden areas, the detector). */
export function HideSection(props: { mode: HideMode; onMode: (m: HideMode) => void; children?: ReactNode }): ReactNode {
  return (
    <Section title={t("Hide")}>
      <div className="sx-stack">
        <Segmented<HideMode> options={HIDE_MODES} value={props.mode} onChange={props.onMode} />
        <div className="vx-trimnote">{t("Draw over anything private to hide it (B).")}</div>
        {props.children}
      </div>
    </Section>
  );
}
