/**
 * "Trust this folder?" — shown when the Space's project has files that can run programs and the folder isn't trusted
 * yet (modules/folderTrust.ts). Until then agents start without the project's settings.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useClient, useCoreEvent } from "@melon/client";
import type { SpaceId } from "@melon/types";

export function TrustBanner({ spaceId }: { spaceId: SpaceId }): ReactNode {
  const client = useClient();
  const [risks, setRisks] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void client.call("trust.status", { spaceId }).then(
      (r) => setRisks(r?.risks ?? []),
      // An older server has no trust list.
      () => setRisks([]),
    );
  }, [client, spaceId]);
  useEffect(() => {
    setDismissed(false);
    load();
  }, [load]);
  useCoreEvent("trust.changed", load);

  if (!risks.length || dismissed) return null;
  return (
    <div className="trust-banner" role="status">
      <style>{CSS}</style>
      <span className="trust-banner__text">
        <b>Trust this folder?</b> Its settings ({risks.join(", ")}) can run commands on {" "}
        this computer. Agents leave them out until you do.
        {error && <span className="trust-banner__error"> {error}</span>}
      </span>
      <button
        className="trust-banner__go"
        onClick={() =>
          void client.call("trust.set", { spaceId, trusted: true }).then(
            () => setRisks([]),
            (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
          )
        }
      >
        Trust
      </button>
      <button className="trust-banner__no" onClick={() => setDismissed(true)}>
        Not now
      </button>
    </div>
  );
}

const CSS = `
.trust-banner{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 10px 0;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-elevated,var(--bg));font-size:12px;color:var(--text)}
.trust-banner__text{flex:1;min-width:200px;line-height:1.45}
.trust-banner__error{color:var(--danger,#e5534b)}
.trust-banner button{flex:none;font:inherit;border:1px solid var(--border);border-radius:6px;padding:3px 10px;background:transparent;color:inherit;cursor:pointer}
.trust-banner .trust-banner__go{background:var(--accent);border-color:var(--accent);color:var(--on-accent,#fff)}
`;
