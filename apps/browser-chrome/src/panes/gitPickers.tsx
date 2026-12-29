/** The Git tool's popovers: the branch picker, and the panel holding pull requests and worktrees. */
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useClient } from "@melon/client";
import type { GitBranch, GitPullRequest, GitWorktree, SpaceId } from "@melon/types";
import { LineIcon } from "./gitIcons.js";
import { errorText, filterBranches, newBranchName } from "./gitModel.js";
import { t } from "@melon/i18n";

/** Close a popover on Escape or a press outside its anchor. */
function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const press = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [ref, open, onClose]);
}

export function BranchPicker(props: {
  current: string | null;
  branches: GitBranch[];
  disabled: boolean;
  onSwitch: (name: string) => void;
  onCreate: (name: string) => void;
}): ReactNode {
  const { branches } = props;
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const close = useRef(() => setOpen(false)).current;
  useDismiss(root, open, close);

  const hits = useMemo(() => filterBranches(branches, query), [branches, query]);
  const create = newBranchName(branches, query);
  const count = hits.length + (create ? 1 : 0);
  useEffect(() => setActive(0), [query, open]);
  useEffect(() => {
    if (open) root.current?.querySelector(".git-branchlist .is-active")?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const choose = (i: number) => {
    setOpen(false);
    setQuery("");
    const hit = hits[i];
    if (hit) {
      if (!hit.current) props.onSwitch(hit.name);
    } else if (create) {
      props.onCreate(create);
    }
  };

  return (
    <div className="git-branch" ref={root}>
      <button
        className="git-branchbtn"
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={props.current ? t("On {current}. Switch or create a branch", { current: props.current }) : t("Switch or create a branch")}
        onClick={() => setOpen(!open)}
      >
        <LineIcon name="branch" size={14} />
        <span className="git-branchbtn__name">
          {props.current ?? <span className="mln-skeleton" style={{ width: 64 }} />}
        </span>
        <LineIcon name="down" size={12} className="git-branchbtn__caret" />
      </button>
      {open && (
        <div className="mln-pop git-pop git-pop--branch">
          <input
            autoFocus
            className="mln-input git-pop__search"
            value={query}
            placeholder={t("Find or create a branch")}
            aria-label={t("Find or create a branch")}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && count) {
                e.preventDefault();
                setActive((active + 1) % count);
              } else if (e.key === "ArrowUp" && count) {
                e.preventDefault();
                setActive((active - 1 + count) % count);
              } else if (e.key === "Enter" && count) {
                e.preventDefault();
                choose(active);
              }
            }}
          />
          <div className="git-branchlist mln-scroll" role="listbox">
            {hits.map((b, i) => (
              <button
                key={b.name}
                role="option"
                aria-selected={b.current}
                className={`mln-pop__item${i === active ? " is-active" : ""}`}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={() => choose(i)}
              >
                <span className="git-branchlist__check">{b.current && <LineIcon name="check" size={14} />}</span>
                <span className="git-branchlist__name">{b.name}</span>
                {b.upstream && <span className="git-branchlist__up">{b.upstream}</span>}
              </button>
            ))}
            {create && (
              <button
                className={`mln-pop__item${hits.length === active ? " is-active" : ""}`}
                onMouseMove={() => hits.length !== active && setActive(hits.length)}
                onClick={() => choose(hits.length)}
              >
                <span className="git-branchlist__check">
                  <LineIcon name="plus" size={14} />
                </span>
                <span className="git-branchlist__name">{t("Create branch {create}", { create })}</span>
              </button>
            )}
            {count === 0 && (
              <div className="git-pop__note">
                {branches.length ? t("No matching branches.") : t("Type a name to create a branch.")}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** A one-field inline form inside the panel, in place of window.prompt. */
function InlineField(props: {
  placeholder: string;
  action: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}): ReactNode {
  const [value, setValue] = useState("");
  const submit = () => {
    if (value.trim()) props.onSubmit(value.trim());
  };
  return (
    <div className="git-inline">
      <input
        autoFocus
        className="mln-input"
        value={value}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
          if (e.key === "Escape") {
            e.stopPropagation();
            props.onCancel();
          }
        }}
      />
      <button className="mln-btn mln-btn--primary git-btn-sm" disabled={!value.trim()} onClick={submit}>
        {props.action}
      </button>
    </div>
  );
}

/** Refresh, pull requests and worktrees: everything that shouldn't sit in the main toolbar. */
export function MorePanel(props: {
  spaceId: SpaceId;
  repo?: string;
  worktrees: GitWorktree[] | null;
  onWorktrees: (w: GitWorktree[]) => void;
  onRefresh: () => void;
  onOpenPr: (url: string) => void;
}): ReactNode {
  const client = useClient();
  const { spaceId, worktrees, onWorktrees } = props;
  const rp = props.repo ? { repo: props.repo } : {};
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<"pr" | "worktree" | null>(null);
  const [prs, setPrs] = useState<GitPullRequest[] | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ path: string; force: boolean } | null>(null);
  const close = useRef(() => setOpen(false)).current;
  useDismiss(root, open, close);

  useEffect(() => {
    if (!open) return;
    setForm(null);
    setError(null);
    setRemoving(null);
    let live = true;
    client
      .call("git.prList", { spaceId, ...rp })
      .then((p) => live && setPrs(p))
      .catch(() => live && setPrs([]));
    return () => {
      live = false;
    };
  }, [client, open, spaceId]);

  const act = (fn: () => Promise<void>, describe: (msg: string) => string = (m) => m) => {
    setWorking(true);
    setError(null);
    fn()
      .catch((e) => setError(describe(errorText(e))))
      .finally(() => setWorking(false));
  };
  const addWorktree = (branch: string) =>
    act(async () => {
      onWorktrees(await client.call("git.worktreeAdd", { spaceId, ...rp, branch }));
      setForm(null);
    });
  const removeWorktree = (path: string, force: boolean) =>
    act(async () => {
      try {
        onWorktrees(await client.call("git.worktreeRemove", { spaceId, ...rp, path, force }));
        setRemoving(null);
      } catch (e) {
        // Uncommitted work blocks a plain remove: the same confirm now offers to force it, and says what that loses.
        if (!force) setRemoving({ path, force: true });
        throw e;
      }
    });
  const prune = () =>
    act(async () => {
      onWorktrees(await client.call("git.worktreePrune", { spaceId, ...rp }));
    });
  const createPr = (title: string) =>
    act(
      async () => {
        const pr = await client.call("git.prCreate", { spaceId, ...rp, title });
        setForm(null);
        setOpen(false);
        if (pr.url) props.onOpenPr(pr.url);
      },
      (m) => t("gh: {m} (is the GitHub CLI installed and signed in?)", { m }),
    );

  return (
    <div className="git-more" ref={root}>
      <button
        className={`mln-icon-btn git-iconbtn${open ? " is-open" : ""}`}
        title={t("More: refresh, pull requests, worktrees")}
        aria-label={t("More")}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <LineIcon name="more" />
      </button>
      {open && (
        <div className="mln-pop git-pop git-pop--more mln-scroll">
          <button
            className="mln-pop__item"
            onClick={() => {
              setOpen(false);
              props.onRefresh();
            }}
          >
            <LineIcon name="sync" size={14} />{t("Refresh")}</button>

          {error && (
            <div className="git-pop__err" role="alert">
              {error}
            </div>
          )}

          <div className="mln-pop__label">{t("Pull requests")}</div>
          {form === "pr" ? (
            <InlineField
              placeholder={t("Pull request title")}
              action={t("Create")}
              onSubmit={createPr}
              onCancel={() => setForm(null)}
            />
          ) : (
            <button className="mln-pop__item" disabled={working} onClick={() => setForm("pr")}>
              <LineIcon name="pr" size={14} />{t("Create pull request")}</button>
          )}
          {prs?.map((pr) => (
            <button key={pr.number} className="mln-pop__item" title={pr.title} onClick={() => props.onOpenPr(pr.url)}>
              <span className="git-pop__num">#{pr.number}</span>
              <span className="git-branchlist__name">{pr.title}</span>
              {pr.isDraft && <span className="git-branchlist__up">{t("Draft")}</span>}
            </button>
          ))}

          <div className="mln-pop__label">{t("Worktrees")}</div>
          {worktrees === null && <span className="mln-skeleton git-pop__skeleton" />}
          {worktrees?.map((wt) => {
            const name = wt.path.split("/").pop() || wt.path;
            const confirm = removing?.path === wt.path ? removing : null;
            const note = wt.branch ?? (wt.detached ? "detached" : "");
            return (
              <div key={wt.path} className="git-wt" title={wt.path}>
                {confirm ? (
                  <>
                    <span className="git-wt__ask">
                      {confirm.force ? t("Force remove and discard its changes?") : t("Remove {name}?", { name })}
                    </span>
                    <button
                      className="mln-btn git-btn-sm git-btn-danger"
                      disabled={working}
                      onClick={() => removeWorktree(wt.path, confirm.force)}
                    >{t("Remove")}</button>
                    <button className="mln-btn mln-btn--ghost git-btn-sm" onClick={() => setRemoving(null)}>{t("Cancel")}</button>
                  </>
                ) : (
                  <>
                    <LineIcon name={wt.locked ? "lock" : "worktree"} size={14} className="git-ficon" />
                    <span className="git-path">
                      <span className="git-path__name">{name}</span>
                      {note && <span className="git-path__dir">{note}</span>}
                    </span>
                    {wt.main && <span className="mln-chip git-wt__chip">{t("Main")}</span>}
                    {wt.locked && <span className="mln-chip git-wt__chip">{t("Locked")}</span>}
                    {wt.prunable && <span className="mln-chip git-wt__chip">{t("Stale")}</span>}
                    {!wt.main && (
                      <button
                        className="git-act"
                        title={t("Remove worktree")}
                        aria-label={t("Remove worktree {name}", { name })}
                        onClick={() => setRemoving({ path: wt.path, force: false })}
                      >
                        <LineIcon name="close" size={14} />
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {form === "worktree" ? (
            <InlineField
              placeholder={t("New branch name")}
              action={t("Create")}
              onSubmit={addWorktree}
              onCancel={() => setForm(null)}
            />
          ) : (
            <button className="mln-pop__item" disabled={working} onClick={() => setForm("worktree")}>
              <LineIcon name="plus" size={14} />{t("New worktree")}</button>
          )}
          {worktrees?.some((w) => w.prunable) && (
            <button className="mln-pop__item" disabled={working} onClick={prune}>
              <LineIcon name="close" size={14} />{t("Prune stale worktrees")}</button>
          )}
        </div>
      )}
    </div>
  );
}
