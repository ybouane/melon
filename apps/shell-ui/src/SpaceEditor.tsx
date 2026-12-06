import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useState } from "react";
import { callCore } from "./core.js";
import type { Environment } from "./Connections.js";
import { Icon } from "./icons.js";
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
  const [more, setMore] = useState(false);
  const [dir, setDir] = useState(false);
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
      <div className="hero">
        <span className="big-icon" style={{ background: accent }}>{icon}</span>
        <input autoFocus value={name} placeholder="Name your space" onChange={(e) => setName(e.target.value)} />
      </div>
      <h5>Icon</h5>
      <div className="emojis">
        {EMOJIS.map((e) => (
          <button type="button" key={e} className={e === icon ? "on" : ""} onClick={() => setIcon(e)}>
            {e}
          </button>
        ))}
      </div>
      <div className="more">
        <button type="button" onClick={() => setMore(!more)}>
          <Icon name="sparkles" size={15} /> More Emoji
        </button>
        {more && (
          <input
            autoFocus
            maxLength={8}
            placeholder="Type or paste an emoji (Win + .)"
            onChange={(e) => e.target.value.trim() && setIcon(e.target.value.trim())}
          />
        )}
      </div>
      <h5>Color</h5>
      <div className="swatches">
        {COLORS.slice(0, 12).map((c) => (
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
        <label className="custom">
          Custom <Icon name="chevron.right" size={11} />
          <input
            type="color"
            value={/^#[0-9a-f]{6}$/i.test(accent) ? accent : "#2f5fd0"}
            onChange={(e) => {
              setAccent(e.target.value);
              props.preview(e.target.value);
            }}
          />
        </label>
      </div>
      {!space && (
        <>
          <h5>Profile</h5>
          <select value={own ? "own" : "default"} onChange={(e) => setOwn(e.target.value === "own")} aria-label="Profile">
            <option value="default">Default</option>
            <option value="own">Its own profile</option>
          </select>
          <p className="note">Spaces on the same profile share cookies, logins, history &amp; extensions.</p>
        </>
      )}
      <div className="dir">
        <button type="button" className="dir-head" onClick={() => setDir(!dir)}>
          <Icon name="folder" size={18} />
          <span>
            <strong>Project Directory</strong>
            <small>{folder ? folder : "Optional — scope terminal/agents to a project"}</small>
          </span>
          <Icon name={dir ? "chevron.down" : "chevron.right"} size={13} />
        </button>
        {(dir || folder || serverId) && (
          <div className="dir-body">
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
              placeholder={serverId ? "Project folder on the server, e.g. /home/me/app" : "Project folder, e.g. C:\\Projects\\app"}
              onChange={(e) => setFolder(e.target.value)}
            />
          </div>
        )}
      </div>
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
