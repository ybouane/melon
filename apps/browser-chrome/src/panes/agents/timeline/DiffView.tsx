/**
 * A turn's or a file's diff: @pierre/diffs when it has loaded (unified or split), the plain diff before that and if it
 * can't load (a strict page blocking its highlighter, an odd patch).
 */
import { Component, Suspense, lazy, useState, type ReactNode } from "react";
import { DiffText } from "../ui.js";
import { t } from "@melon/i18n";

const PierreDiff = lazy(() => import("./PierreDiff.js"));

class Fallback extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const usePierre = (): boolean => {
  try {
    return localStorage.getItem("melon.agent.diffs") !== "plain";
  } catch {
    return true;
  }
};

export function DiffView({ diff }: { diff: string }): ReactNode {
  const [style, setStyle] = useState<"unified" | "split">("unified");
  const plain = <DiffText diff={diff} />;
  if (!usePierre()) return plain;
  return (
    <div className="ag-diffview">
      <div className="mln-segmented ag-diffview__mode" role="tablist" aria-label={t("Diff layout")}>
        {(["unified", "split"] as const).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={style === m}
            className={style === m ? "is-on" : ""}
            onClick={() => setStyle(m)}
          >
            {m === "unified" ? t("Unified") : t("Split")}
          </button>
        ))}
      </div>
      <Fallback fallback={plain}>
        <Suspense fallback={plain}>
          <PierreDiff diff={diff} diffStyle={style} />
        </Suspense>
      </Fallback>
    </div>
  );
}
