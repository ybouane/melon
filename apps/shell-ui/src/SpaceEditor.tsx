import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useState } from "react";
import { callCore } from "./core.js";
import type { Environment } from "./Connections.js";
import type { Space, SpaceInput } from "./spaces.js";

const EMOJIS = ["🍉", "🚀", "💼", "🎨", "🧪", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙", "🔥", "🧠", "📦", "🎵", "🐙", "🌸", "💡", "🏗️"];
/** The macOS palette: soft pastel accents, then deeper ones. */
export const COLORS = [
  "#F2A6A6", "#F5C39B", "#F3E1A0", "#BFE3A8", "#A8DCD1", "#A6CFE8",
  "#AEB8F0", "#C9AEE8", "#EEA9D2", "#C3CAD2", "#9DD9C4", "#E8B89B",
  "#2f5fd0", "#7c6cf0", "#2f9e8f", "#c2410c",
];

interface Props {
  host: Host;
  /** The Space being edited; absent when making a new one. */
  space?: Space;
  /** Shows the new look while the choices are made. */
  preview(accent: string): void;
  save(input: SpaceInput): void;
  remove?(): void;
  cancel(): void;
}

export const SpaceEditor = forwardRef<HTMLFormElement, Props>(function SpaceEditor(props, ref) {
  const { space } = props;
  const [name, setName] = useState(space?.name ?? "");
  const [icon, setIcon] = useState(space?.icon ?? "🍉");
  const [accent, setAccent] = useState(space?.accent ?? COLORS[12]!);
  const [folder, setFolder] = useState(space?.folder?.path ?? "");
  const [own, setOwn] = useState(false);
  const [servers, setServers] = useState<readonly Environment[]>([]);
  const [serverId, setServerId] = useState(space?.folder?.environmentId ?? "");
  useEffect(() => {
    callCore<Environment[]>(props.host, "remote.environments", {}, 4000).then(setServers, () => {});
  }, [props.host]);
  const server = servers.find((e) => e.environmentId === serverId);
  return (
    <form
      ref={ref}
      className="command-bar form editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) props.save({
            name: name.trim(),
            icon,
            accent,
            folder: folder.trim(),
            server: serverId ? { environmentId: serverId, ssh: server?.sshHost ?? space?.folder?.ssh } : undefined,
            ownProfile: own,
          });
      }}
      onKeyDown={(e) => e.key === "Escape" && props.cancel()}
    >
      <h3>{space ? "Edit Space" : "New Space"}</h3>
      <div className="name-row">
        <span className="big-icon">{icon}</span>
        <input autoFocus value={name} placeholder="Space name" onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="emojis">
        {EMOJIS.map((e) => (
          <button type="button" key={e} className={e === icon ? "on" : ""} onClick={() => setIcon(e)}>
            {e}
          </button>
        ))}
      </div>
      <div className="swatches">
        {COLORS.map((c) => (
          <button
            type="button"
            key={c}
            aria-label={c}
            className={c === accent ? "on" : ""}
            style={{ background: c }}
            onClick={() => {
              setAccent(c);
              props.preview(c);
            }}
          />
        ))}
      </div>
      {(servers.length > 0 || serverId) && (
        <select value={serverId} onChange={(e) => setServerId(e.target.value)} aria-label="Where the project is">
          <option value="">On this computer</option>
          {servers.map((e) => (
            <option key={e.environmentId} value={e.environmentId}>
              On {e.name}
            </option>
          ))}
        </select>
      )}
      <input
        value={folder}
        placeholder={serverId ? "Project folder on the server, e.g. /home/me/app" : "Project folder (optional), e.g. C:\\Projects\\app"}
        onChange={(e) => setFolder(e.target.value)}
      />
      {!space && (
        <label className="check">
          <input type="checkbox" checked={own} onChange={(e) => setOwn(e.target.checked)} />
          Separate cookies and logins
        </label>
      )}
      <div className="actions">
        {props.remove && (
          <button type="button" className="danger" onClick={props.remove}>
            Delete Space
          </button>
        )}
        <span className="grow" />
        <button type="button" onClick={props.cancel}>
          Cancel
        </button>
        <button type="submit" className="primary">
          {space ? "Save" : "Create Space"}
        </button>
      </div>
    </form>
  );
});
