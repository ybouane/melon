/**
 * The window's minimize / maximize / close buttons. Windows keeps its own rectangular caption buttons; Linux draws the round
 * ones GNOME and libadwaita do (also Yaru), in the order and on the side the desktop's button layout says (GNOME's
 * `button-layout`, KDE's ButtonsOnLeft/Right; the shell sends it as `buttons`: "left|right", each a list of
 * minimize, maximize, close).
 */
import type { Host } from "@melon/bridge";
import { Icon } from "./icons.js";
import { t } from "@melon/i18n";

type Button = "minimize" | "maximize" | "close";

/** "left|right" → the buttons on each side; nothing sent means the usual three on the right. */
export function buttonLayout(buttons: string | undefined): { left: Button[]; right: Button[] } {
  if (!buttons) return { left: [], right: ["minimize", "maximize", "close"] };
  const [left = "", right = ""] = buttons.split("|");
  const list = (s: string) => s.split(",").filter((b): b is Button => b === "minimize" || b === "maximize" || b === "close");
  return { left: list(left), right: list(right) };
}

export function WindowButtons({
  host,
  maximized,
  platform,
  buttons,
  side,
}: {
  host: Host;
  maximized: boolean;
  platform?: string;
  buttons?: string;
  side?: "left" | "right";
}) {
  const send = (type: "window.minimize" | "window.toggleMaximize" | "window.close") => host.send({ type });
  if (platform === "linux") {
    const mine = buttonLayout(buttons)[side ?? "right"];
    if (!mine.length) return null;
    return (
      <div className={`window-buttons gnome ${side ?? "right"}`}>
        {mine.map((b) =>
          b === "minimize" ? (
            <button key={b} tabIndex={-1} aria-label={t("Minimize")} onClick={() => send("window.minimize")}>
              <Icon name="window.minimize" />
            </button>
          ) : b === "maximize" ? (
            <button key={b} tabIndex={-1} aria-label={maximized ? t("Restore") : t("Maximize")} onClick={() => send("window.toggleMaximize")}>
              <Icon name={maximized ? "window.restore" : "window.maximize"} />
            </button>
          ) : (
            <button key={b} tabIndex={-1} aria-label={t("Close")} className="close" onClick={() => send("window.close")}>
              <Icon name="window.close" />
            </button>
          ),
        )}
      </div>
    );
  }
  if (side === "left") return null;
  return (
    <div className="window-buttons">
      <button tabIndex={-1} aria-label={t("Minimize")} onClick={() => send("window.minimize")}>
        <Icon name="window.minimize" />
      </button>
      <button tabIndex={-1} aria-label={maximized ? t("Restore") : t("Maximize")} onClick={() => send("window.toggleMaximize")}>
        <Icon name={maximized ? "window.restore" : "window.maximize"} />
      </button>
      <button tabIndex={-1} aria-label={t("Close")} className="close" onClick={() => send("window.close")}>
        <Icon name="window.close" />
      </button>
    </div>
  );
}
