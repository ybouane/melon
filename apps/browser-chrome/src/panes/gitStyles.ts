/** The Git tool's styles. Layout and row parts on top of the `.mln-*` kit; every color is a token. */
export const GIT_CSS = `
.git{position:relative;flex-direction:row;width:100%;container-type:inline-size}
.git-left{position:relative;z-index:4;display:flex;flex-direction:column;flex:0 0 var(--git-col);min-width:240px;max-width:calc(100% - 321px);height:100%}
.git-right{display:flex;flex-direction:column;flex:1;min-width:0;height:100%}
.git-right__bar{gap:8px}
.git-right__body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto}
.git-right__meta{color:var(--text-faint);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto}
.git-back{display:none}
@container (max-width: 640px){
  .git-left{flex:1 1 auto;max-width:none}
  .git-divider{display:none}
  .git-right{display:none}
  .git.has-selection .git-left{display:none}
  .git.has-selection .git-right{display:flex}
  .git-back{display:grid}
  .git-right__meta{display:none}
}

/* The hairline is 1px; the grab area is wider and sits over it without moving the layout. */
.git-divider{position:relative;z-index:3;flex:0 0 1px;background:var(--border-subtle);cursor:col-resize;outline:none;touch-action:none}
.git-divider::before{content:"";position:absolute;inset:0 -4px}
.git-divider::after{content:"";position:absolute;inset:0;background:var(--accent);opacity:0;transition:opacity var(--dur) var(--ease)}
.git-divider:hover::after,.git-divider.is-dragging::after,.git-divider:focus-visible::after{opacity:1}
.git.is-resizing{cursor:col-resize;user-select:none}

/* Shared small parts */
.git-spin{animation:git-spin .8s linear infinite}
@keyframes git-spin{to{transform:rotate(360deg)}}
.git-delayed{animation:git-fade .16s var(--ease) .14s both}
@keyframes git-fade{from{opacity:0}}
.git-act{display:grid;place-items:center;flex:none;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--text-muted);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease),transform var(--dur) var(--ease)}
.git-act:hover{background:var(--bg-active);color:var(--text)}
.git-act:active{transform:scale(.92)}
.git-act:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent)}
.git-act:disabled{opacity:.4;pointer-events:none}
.git-iconbtn{width:28px;height:28px;flex:none;border-radius:8px}
.git-iconbtn.is-open{background:var(--bg-hover);color:var(--text)}
.git-iconbtn svg{width:16px;height:16px}
.git-seg button:focus-visible{outline:none;box-shadow:var(--ring)}
.git-seg button:active{background:var(--bg-hover)}
.git-seg--icons{padding:2px}
.git-seg--icons button{display:grid;place-items:center;width:28px;height:24px;padding:0}
.git-ficon{color:var(--text-faint)}
.git-btn-sm{height:var(--control-h-sm);padding:0 10px;border-radius:8px;font-size:12px}
.git-btn-danger{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 40%,transparent);background:color-mix(in srgb,var(--danger) 10%,transparent)}
.git-btn-danger:hover{background:color-mix(in srgb,var(--danger) 18%,transparent);border-color:var(--danger)}
.git-path{display:flex;align-items:baseline;gap:6px;min-width:0;flex:0 1 auto;overflow:hidden;white-space:nowrap}
.git-path__name{flex:0 1 auto;min-width:24px;overflow:hidden;text-overflow:ellipsis;color:var(--text);font-size:13px}
.git-path__dir{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--text-faint);font-size:12px}
.git-path__arrow{align-self:center;color:var(--text-faint)}
.git-hash{font-family:var(--font-mono);font-size:11.5px;flex:none}

/* Toolbar */
.git-bar{gap:4px}
.git-branch{flex:1;min-width:0}
.git-branchbtn{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--text);font:600 13px/1 var(--font-ui);cursor:default;transition:background var(--dur) var(--ease)}
.git-branchbtn:hover:not(:disabled){background:var(--bg-hover)}
.git-branchbtn:active:not(:disabled){background:var(--bg-active)}
.git-branchbtn:focus-visible{outline:none;box-shadow:var(--ring)}
.git-branchbtn:disabled{opacity:.55}
.git-branchbtn__name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align: start}
.git-branchbtn__caret{color:var(--text-faint)}
.git-sync{display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;min-width:28px;height:28px;padding:0 6px;border:0;border-radius:8px;background:transparent;color:var(--text-muted);font:600 12px/1 var(--font-ui);font-variant-numeric:tabular-nums;cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease),transform var(--dur) var(--ease)}
.git-sync:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.git-sync:active:not(:disabled){transform:scale(.95)}
.git-sync:focus-visible{outline:none;box-shadow:var(--ring)}
.git-sync:disabled{opacity:.45}
.git-sync.is-due{color:var(--accent-text)}
.git-sync.is-working{opacity:1;color:var(--text)}
.git-sub{display:flex;align-items:center;gap:6px;flex:none;padding:6px 10px;border-bottom:1px solid var(--border-subtle)}
.git-sub .mln-segmented{flex:1;min-width:0}
.git-tabcount{margin-inline-start:5px;color:var(--text-faint);font-variant-numeric:tabular-nums}

/* Popovers. Pinned to the column's left edge, so they stay on screen however narrow it is. */
.git-pop{position:absolute;inset-inline-start:10px;z-index:30;width:320px;max-width:calc(100vw - 20px)}
.git-pop--branch{top:38px;display:flex;flex-direction:column;gap:5px;max-height:min(380px,calc(100vh - 48px))}
.git-pop--more{top:86px;max-height:min(460px,calc(100vh - 96px));overflow:auto}
.git-pop__search{height:30px;padding:0 9px;border-radius:8px;flex:none}
.git-branchlist{overflow:auto;min-height:0}
.git-branchlist__check{display:grid;place-items:center;flex:none;width:16px;height:16px;color:var(--accent-text)}
.git-branchlist__name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.git-branchlist__up{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-faint);font-size:11.5px}
.git-pop__note{padding:10px 9px;color:var(--text-muted);font-size:12px}
.git-pop__num{flex:none;color:var(--text-faint);font-variant-numeric:tabular-nums}
.git-pop__err{margin:4px;padding:7px 9px;border-radius:8px;background:color-mix(in srgb,var(--danger) 10%,transparent);color:var(--danger);font-size:12px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere}
.git-pop__skeleton{margin:8px 9px;width:60%}
.git-inline{display:flex;align-items:center;gap:6px;padding:3px 4px}
.git-inline .mln-input{height:var(--control-h-sm);padding:0 8px;border-radius:8px;font-size:12.5px}
.git-wt{display:flex;align-items:center;gap:8px;min-height:30px;padding-block: 2px 2px; padding-inline: 9px 2px;border-radius:8px}
.git-wt:hover{background:var(--bg-hover)}
.git-wt .git-path{flex:1}
.git-wt__chip{height:18px;padding:0 6px;font-size:10.5px;background:var(--bg-hover)}
.git-wt__ask{flex:1;min-width:0;font-size:12px;color:var(--text);line-height:1.3}

/* Inline errors */
.git-err{display:flex;align-items:flex-start;gap:8px;flex:none;margin:8px 10px 0;padding-block: 8px 8px; padding-inline: 10px 6px;border-radius:10px;background:color-mix(in srgb,var(--danger) 10%,transparent);color:var(--danger);animation:git-fade var(--dur) var(--ease)}
.git-err__body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.git-err__title{font:600 12.5px/1.3 var(--font-ui)}
.git-err__msg{max-height:112px;overflow:auto;color:var(--text);font:11.5px/1.45 var(--font-mono);white-space:pre-wrap;overflow-wrap:anywhere}
.git-err__actions{display:flex;align-items:center;gap:2px;flex:none}
.git-err .git-act{color:var(--danger)}

/* Lists */
.git-list{flex:1;min-height:0;overflow:auto;padding:0 6px 8px;outline:none}
.git-grouphdr{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:6px;height:30px;margin:0 -6px;padding-block: 0 0; padding-inline: 14px 6px;background:var(--bg);color:var(--text-muted);font:600 12px/1 var(--font-ui)}
.git-grouphdr__count{color:var(--text-faint);font-weight:500;font-variant-numeric:tabular-nums}
.git-grouphdr__acts{display:flex;align-items:center;gap:0;margin-inline-start:auto;opacity:0;transition:opacity var(--dur) var(--ease)}
.git-grouphdr:hover .git-grouphdr__acts,.git-grouphdr:focus-within .git-grouphdr__acts{opacity:1}
.git-group + .git-group{margin-top:6px}
.git-row{gap:7px;padding-block: 0 0; padding-inline: 8px 4px}
.git-row .git-path{flex:1}
.git-row.is-pending{opacity:.5}
.git-list .mln-listrow:active{background:var(--bg-active)}
.git-list:focus-visible .mln-listrow.is-on{box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.git-row__acts{display:flex;align-items:center;flex:none;opacity:0;transition:opacity var(--dur) var(--ease)}
.git-row:hover .git-row__acts,.git-row.is-on .git-row__acts,.git-row:focus-within .git-row__acts{opacity:1}
.git-letter{flex:none;width:16px;text-align:center;font:600 11.5px/1 var(--font-mono)}
.git-letter.modified{color:var(--warning)}
.git-letter.added{color:var(--success)}
.git-letter.deleted,.git-letter.conflict{color:var(--danger)}
.git-letter.renamed{color:var(--accent-text)}
.git-confirm{display:flex;align-items:center;gap:6px;flex:1;min-width:0}
.git-confirm__ask{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.git-grouphdr .git-confirm{margin-inline-start:4px}
.git-skeleton-row{display:flex;align-items:center;gap:8px;height:28px;padding:0 8px}
.git-skeleton-row .mln-skeleton:first-child{flex:none;width:14px;height:14px}

/* History */
.git-commit-row{flex-direction:column;align-items:stretch;gap:3px;min-height:46px;padding:6px 8px;justify-content:center}
.git-commit-row__subject{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.git-commit-row__meta{display:flex;align-items:baseline;gap:8px;min-width:0;color:var(--text-faint);font-size:12px}
.git-commit-row__author{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.git-commit-row__time{flex:none}
.git-commit-row .git-hash{margin-inline-start:auto}
.git-showmore{display:block;width:100%;margin-top:6px}

/* Commit box */
.git-commitbox{display:flex;flex-direction:column;gap:6px;flex:none;padding:10px;border-top:1px solid var(--border-subtle)}
.git-msg{display:block;field-sizing:content;min-height:34px;max-height:160px;padding:7px 10px;overflow:auto;border-radius:9px;line-height:1.45}
.git-commitbox__meta{display:flex;align-items:center;gap:8px;min-height:18px;color:var(--text-faint);font-size:12px}
.git-commitbox__hint{flex:1;min-width:0;line-height:1.3}
.git-commitbox__hint.is-done{color:var(--success)}
.git-commitbox__count{font-variant-numeric:tabular-nums}
.git-commitbox__count.over{color:var(--warning)}
.git-commitbox__keys{display:inline-flex;gap:2px;flex:none}
.git-commitbtn{width:100%}
.git-commitbtn__name{overflow:hidden;text-overflow:ellipsis}

/* Diff */
.gd-counts{display:inline-flex;gap:6px;flex:none;font:500 12px/1 var(--font-mono)}
.gd-add{color:var(--diff-add-fg)}
.gd-del{color:var(--diff-del-fg)}
.gd-skeleton{display:flex;flex-direction:column;gap:12px;padding:16px}
.gd-file{border-bottom:1px solid var(--border-subtle)}
.gd-file .mln-empty{padding:20px}
.gd-file__hdr{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:7px;height:36px;padding-block: 0 0; padding-inline: 6px 8px;background:var(--bg-raised);border-bottom:1px solid var(--border-subtle)}
.gd-file__hdr .git-path{flex:0 1 auto}
.gd-file__hdr .gd-counts{margin-inline-start:auto;margin-inline-end:2px}
.gd-scroll{overflow-x:auto;flex:1 0 auto}
.gd-body{min-width:100%;width:max-content;font:12px/19px var(--font-mono);color:var(--text)}
.gd-body.split{width:100%}
.gd-hunk__hdr{display:flex;align-items:baseline;gap:10px;min-height:26px;padding:4px 12px;background:var(--bg-raised);color:var(--text-faint);font-size:11.5px;line-height:18px;white-space:nowrap}
.gd-hunk__range{position:sticky;inset-inline-start:12px}
.gd-hunk__section{color:var(--text-muted)}
.gd-line{--t:transparent;display:grid;background:var(--t)}
.gd-line.add{--t:var(--diff-add-bg)}
.gd-line.del{--t:var(--diff-del-bg)}
.gd-line.empty{background:color-mix(in srgb,var(--text) 3%,transparent)}
.gd-line--unified{grid-template-columns:44px 44px 18px minmax(0,1fr)}
.gd-line--cell{grid-template-columns:44px 18px minmax(0,1fr);min-width:0}
/* Gutters stay put while long lines scroll: opaque surface + the same tint, so they match the row behind them. */
.gd-no{position:sticky;padding-inline-end:8px;text-align: end;color:var(--text-faint);font-size:11px;background:linear-gradient(var(--t),var(--t)),var(--bg);user-select:none}
.gd-line--unified .gd-no:nth-child(1){inset-inline-start:0}
.gd-line--unified .gd-no:nth-child(2){inset-inline-start:44px}
.gd-no.is-link:hover{color:var(--accent-text);text-decoration:underline}
.gd-sign{position:sticky;inset-inline-start:88px;text-align:center;background:linear-gradient(var(--t),var(--t)),var(--bg);user-select:none}
.gd-line--cell .gd-sign{position:static}
.gd-line.add .gd-sign{color:var(--diff-add-fg)}
.gd-line.del .gd-sign{color:var(--diff-del-fg)}
.gd-text{padding-inline-end:16px;white-space:pre}
.gd-body.split .gd-text{white-space:pre-wrap;overflow-wrap:anywhere;padding-inline-end:8px}
.gd-pair{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.gd-pair>.gd-line+.gd-line{border-inline-start:1px solid var(--border-subtle)}
.gd-word{border-radius:3px;color:inherit}
.gd-word.add{background:color-mix(in srgb,var(--diff-add-fg) 28%,transparent)}
.gd-word.del{background:color-mix(in srgb,var(--diff-del-fg) 28%,transparent)}
.git-repo{display:flex;align-items:center;gap:6px;padding:4px 12px 2px;font-size:11.5px;color:var(--text-muted);min-width:0}
.git-repo__name{color:var(--text);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.git-repo__btn{border:0;background:none;color:var(--accent-text);font:inherit;cursor:pointer;padding:0 2px;white-space:nowrap}
.git-repo__btn:hover{text-decoration:underline}
.git-repo__input{flex:1;min-width:0;font:inherit;color:var(--text);background:var(--bg-sunken);border:1px solid var(--border);border-radius:6px;padding:3px 6px;outline:none}
`;
