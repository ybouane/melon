/** Styles for the Files tool, plus the parts of `filesUi` the Editor reuses (popovers, banners, path bar). */
export const FILES_UI_CSS = `
.fx-svg{display:block;flex:none}
.fx-spin{display:inline-block;flex:none;width:14px;height:14px;border-radius:50%;border:1.6px solid var(--border-strong);border-top-color:var(--text-muted);animation:fx-spin .7s linear infinite}
@keyframes fx-spin{to{transform:rotate(360deg)}}
.fx-ftype{display:inline-flex;flex:none;color:var(--text-muted)}
.fx-fam-folder{color:var(--accent-text)}
.fx-fam-code{color:color-mix(in srgb,var(--accent-text) 55%,var(--text-muted))}
.fx-fam-doc{color:var(--text-muted)}
.fx-fam-data{color:color-mix(in srgb,var(--warning) 60%,var(--text-muted))}
.fx-fam-image{color:color-mix(in srgb,var(--success) 60%,var(--text-muted))}
.fx-fam-media{color:color-mix(in srgb,var(--danger) 45%,var(--text-muted))}
.fx-fam-archive{color:var(--text-faint)}
.fx-fam-file{color:var(--text-faint)}

.fx-pop{z-index:60;max-height:min(calc(100vh - 16px),380px);overflow:auto}
.fx-pop .mln-pop__item:focus-visible{outline:none;background:var(--accent-soft)}
.fx-pop .mln-pop__item:active:not(:disabled){background:var(--accent-line)}
.fx-pop-ico{display:inline-flex;flex:none;color:var(--text-muted)}
.fx-pop-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fx-pop-hint{flex:none;margin-inline-start:12px;color:var(--text-faint);font-size:12px}
.fx-pop-check{display:inline-flex;flex:none;margin-inline-start:12px;color:var(--accent-text)}
.fx-pop-sep{height:1px;margin:5px 4px;background:var(--border-subtle)}
.fx-pop-empty{display:flex;align-items:center;justify-content:center;gap:8px;min-height:60px;color:var(--text-muted);font-size:12px}

.fx-path{display:flex;align-items:center;flex:1 1 0;min-width:0;overflow:hidden;font-size:13px}
.fx-crumb-wrap{display:inline-flex;align-items:center;min-width:0}
.fx-crumb-wrap:last-child{flex:0 1 auto}
.fx-crumb{display:inline-flex;align-items:center;gap:5px;min-width:26px;height:26px;max-width:220px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--text-muted);font:500 13px/1 var(--font-ui);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.fx-crumb:hover{background:var(--bg-hover);color:var(--text)}
.fx-crumb:active{background:var(--bg-active)}
.fx-crumb:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-crumb.is-current{color:var(--text)}
.fx-crumb.is-drop{background:var(--accent-soft);color:var(--text);box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-crumb .fx-svg{color:var(--accent-text)}
.fx-crumb-more .fx-svg{color:inherit}
.fx-crumb-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 0}
.fx-crumb-sep{display:inline-flex;flex:none;width:18px;justify-content:center;color:var(--text-faint)}
.fx-crumb-peek{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;margin:0 -4px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--text-faint);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.fx-crumb-peek:hover{background:var(--bg-hover);color:var(--text)}
.fx-crumb-peek:active{background:var(--bg-active)}
.fx-crumb-peek:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}

.fx-scrim{position:absolute;inset:0;z-index:40;display:flex;align-items:flex-start;justify-content:center;padding-top:72px;background:color-mix(in srgb,var(--bg) 55%,transparent);animation:fx-fade .13s var(--ease)}
@keyframes fx-fade{from{opacity:0}}
.fx-sheet{width:min(380px,calc(100% - 32px));padding:16px;display:flex;flex-direction:column;gap:8px}
.fx-sheet-title{font:600 14px/1.3 var(--font-ui);color:var(--text);overflow-wrap:anywhere}
.fx-sheet-detail{font-size:12.5px;line-height:1.45;color:var(--text-muted)}
.fx-sheet-input{font:12px/1.4 var(--font-mono);margin-top:2px}
.fx-sheet-problem{font-size:12px;color:var(--danger)}
.fx-sheet-actions{display:flex;justify-content:flex-end;gap:6px;margin-top:6px}
.fx-btn-danger{background:var(--danger);border-color:transparent;color:var(--on-accent)}
.fx-btn-danger:hover{background:var(--danger);border-color:transparent;filter:brightness(1.08)}

.fx-banner{position:relative;z-index:70;display:flex;align-items:center;gap:8px;min-height:36px;flex:none;padding:4px 10px;border-bottom:1px solid var(--border-subtle);font-size:12.5px;color:var(--text);animation:fx-fade .16s var(--ease)}
.fx-banner.is-danger{background:color-mix(in srgb,var(--danger) 10%,transparent)}
.fx-banner.is-warning{background:color-mix(in srgb,var(--warning) 10%,transparent)}
.fx-banner.is-info{background:var(--accent-soft)}
.fx-banner-ico{display:inline-flex;flex:none}
/* Over Quick Look the banner is a toast at the bottom: across the top it covered the preview's Download button. */
.fx:has(.fx-pv) .fx-banner{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);width:max-content;max-width:min(560px,90%);border:1px solid var(--border-strong);border-radius:10px;background:var(--bg-raised);box-shadow:0 8px 28px rgba(0,0,0,.22);animation:none}
.fx-banner.is-danger .fx-banner-ico{color:var(--danger)}
.fx-banner.is-warning .fx-banner-ico{color:var(--warning)}
.fx-banner.is-info .fx-banner-ico{color:var(--accent-text)}
.fx-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fx-banner-btn{flex:none;height:26px;padding:0 9px;border:0;border-radius:6px;background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border-strong);color:var(--text);font:500 12px/1 var(--font-ui);cursor:pointer;transition:background var(--dur) var(--ease)}
.fx-banner-btn:hover{background:var(--bg-hover)}
.fx-banner-btn:active{background:var(--bg-active)}
.fx-banner-btn:focus-visible{outline:none;box-shadow:var(--ring)}
.fx-banner-x{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--text-muted);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.fx-banner-x:hover{background:var(--bg-hover);color:var(--text)}
.fx-banner-x:focus-visible{outline:none;box-shadow:var(--ring)}
`;

export const FILES_CSS = `
.fx{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font-size:13px;container:fxroot/inline-size;outline:none}
.fx-bar .mln-icon-btn{width:30px;height:30px}
.fx-bar .mln-icon-btn svg{width:16px;height:16px}
.fx-bar .mln-icon-btn.is-open{background:var(--bg-active);color:var(--text)}
.fx-nav{display:inline-flex;flex:none;gap:0}
.fx-goto{display:flex;align-items:center;gap:8px;flex:1 1 0;min-width:0;height:30px;padding:0 8px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.fx-goto.is-bad{box-shadow:inset 0 0 0 1px var(--danger)}
.fx-goto input{flex:1;min-width:0;height:100%;padding:0;border:0;outline:none;background:transparent;color:var(--text);font:12.5px var(--font-ui)}
.fx-goto input::placeholder{color:var(--text-faint)}
.fx-goto__hint{flex:none;color:var(--text-faint);font-size:11.5px;white-space:nowrap}
.fx-goto.is-bad .fx-goto__hint{color:var(--danger)}
.fx-search{display:flex;align-items:center;gap:6px;flex:0 1 176px;min-width:96px;height:30px;padding-block: 0 0; padding-inline: 8px 4px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 .5px var(--border);color:var(--text-faint);transition:box-shadow var(--dur) var(--ease)}
.fx-search:focus-within{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.fx-search input{flex:1;min-width:0;height:100%;padding:0;border:0;outline:none;background:transparent;color:var(--text);font:12.5px var(--font-ui)}
.fx-search input::placeholder{color:var(--text-faint)}
.fx-search.is-content{flex:1 1 260px}
.fx-infiles{flex:none;height:22px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--text-faint);font:600 11px var(--font-ui);white-space:nowrap;cursor:default}
.fx-infiles:hover{background:var(--bg-hover);color:var(--text)}
.fx-infiles.is-on{background:var(--accent-soft);color:var(--accent-text)}
.fx-split[hidden]{display:none}
.fx-search-x{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--text-muted);cursor:pointer}
.fx-search-x:hover{background:var(--bg-hover);color:var(--text)}
.fx-bar .mln-segmented{flex:none;padding:2px}
.fx-bar .mln-segmented button{display:inline-flex;align-items:center;justify-content:center;width:30px;height:24px;padding:0;border-radius:6px}
.fx-bar .mln-segmented button:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-bar .mln-segmented button:active{background:var(--bg-active)}
@container fxroot (max-width:600px){
  .mln-bar.fx-bar{height:auto;flex:0 0 auto;flex-wrap:wrap;row-gap:0;padding-block:6px;column-gap:2px}
  .fx-bar .fx-path,.fx-bar .fx-goto{order:10;flex:1 0 100%;margin-top:4px}
  .fx-search{flex:1 1 60px;min-width:56px}
  .fx-bar .mln-icon-btn{width:28px}
  .fx-bar .mln-segmented button{width:26px}
}
/* A split pane: the tools row stays one line — the view toggle goes first, then the history arrows. */
@container fxroot (max-width:380px){.fx-bar .mln-segmented{display:none}}
@container fxroot (max-width:320px){.fx-nav .mln-icon-btn:nth-child(2){display:none}}

.fx-split{flex:1;min-height:0;display:flex}
.fx-main{position:relative;flex:1;min-width:0;display:flex;flex-direction:column;container:fxmain/inline-size}
.fx-body{flex:1;min-height:0;overflow:auto;outline:none}
.fx-list{--c-git:36px;--c-mod:136px;--c-size:72px;--c-act:92px;min-height:100%;padding:0 6px 10px;display:flex;flex-direction:column}
.fx-list.no-git{--c-git:0px}
.fx-list.no-meta{--c-mod:0px;--c-size:0px}
@container fxmain (max-width:640px){.fx-list{--c-size:0px}.fx-c-size{visibility:hidden;padding:0}}
@container fxmain (max-width:500px){.fx-list{--c-mod:0px;--c-act:32px}.fx-act-wide{display:none}.fx-c-mod{visibility:hidden;padding:0}}

.fx-head,.fx-row{display:grid;grid-template-columns:minmax(0,1fr) var(--c-git) var(--c-mod) var(--c-size) var(--c-act);align-items:center;gap:0}
.fx-head{position:sticky;top:0;z-index:2;height:30px;flex:none;margin:0 -6px;padding:0 14px;background:var(--bg);border-bottom:1px solid var(--border-subtle)}
.fx-head>*{min-width:0;overflow:hidden}
.fx-hbtn{display:inline-flex;align-items:center;gap:3px;width:100%;height:26px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--text-muted);font:500 12px/1 var(--font-ui);cursor:pointer;white-space:nowrap;transition:color var(--dur) var(--ease)}
.fx-hbtn:hover,.fx-hbtn.is-on{color:var(--text)}
.fx-hbtn:active{color:var(--text-muted)}
.fx-hbtn:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-hbtn.is-right{justify-content:flex-end}
.fx-hbtn.is-center{justify-content:center}
.fx-rows{padding-top:4px;display:flex;flex-direction:column}
.mln-listrow.fx-row{display:grid;gap:0;flex:none;padding-inline-end:8px;user-select:none;content-visibility:auto;contain-intrinsic-block-size:var(--row-h)}
.mln-listrow.fx-row:active{background:var(--bg-active)}
.mln-listrow.fx-row.is-on:active{background:var(--accent-soft)}
.fx-body.is-kbd:focus .fx-row.is-cursor{box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-row.is-drop{background:var(--accent-soft);box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.is-child{animation:fx-row-in .15s var(--ease)}
.fx-row.is-leaving,.mln-listrow.is-leaving{animation:fx-row-out .13s var(--ease) forwards;pointer-events:none}
@keyframes fx-row-in{from{height:0;min-height:0;opacity:0;transform:translateY(-3px)}to{height:var(--row-h);min-height:var(--row-h)}}
@keyframes fx-row-out{from{height:var(--row-h);min-height:var(--row-h)}to{height:0;min-height:0;opacity:0;transform:translateY(-3px)}}
.fx-c{min-width:0;overflow:hidden;white-space:nowrap;color:var(--text-muted);font-size:12px}
.fx-c-name{display:flex;align-items:center;gap:6px;height:100%;color:var(--text);font-size:13px;padding-inline-start:calc(var(--depth,0)*var(--tree-indent))}
.fx-row.is-dim .fx-c-name,.fx-row.is-dim .fx-c-mod,.fx-row.is-dim .fx-c-size{opacity:.5}
.fx-disc{display:inline-flex;flex:none;align-items:center;justify-content:center;width:22px;height:26px;margin-block: 0 0; margin-inline: -6px -4px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--text-faint);cursor:pointer;transition:color var(--dur) var(--ease)}
.fx-disc:hover{color:var(--text)}
.fx-disc .fx-svg{transition:transform .14s var(--ease)}
.fx-disc.is-open .fx-svg{transform:rotate(90deg)}
.fx-disc-gap{flex:none;width:12px}
.fx-name{min-width:0;overflow:hidden;text-overflow:ellipsis}
.fx-name mark,.fx-rdir mark{background:transparent;color:var(--accent-text);font-weight:600}
.fx-rdir{flex:0 10000 auto;min-width:0;margin-inline-start:2px;overflow:hidden;text-overflow:ellipsis;color:var(--text-faint);font-size:12px}
.fx-rdir mark{font-weight:500}
.fx-c-git{display:flex;align-items:center;justify-content:center;height:100%;font:600 11.5px/1 var(--font-mono)}
.fx-gitdot{width:6px;height:6px;border-radius:50%;background:var(--warning)}
.fx-git-modified,.fx-git-staged{color:var(--warning)}
.fx-git-added,.fx-git-untracked{color:var(--success)}
.fx-git-deleted,.fx-git-conflicted{color:var(--danger)}
.fx-git-renamed{color:var(--accent-text)}
.fx-c-size{text-align: end}
.fx-c-mod{padding-inline-end:8px}
.fx-c-act{display:flex;align-items:center;justify-content:flex-end;gap:1px;height:100%;opacity:0;transition:opacity .12s var(--ease)}
.fx-row:hover .fx-c-act,.fx-row.is-cursor .fx-c-act{opacity:1}
.fx-act{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--text-muted);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.fx-act:hover{background:var(--bg-active);color:var(--text)}
.fx-act:active{background:var(--border)}
.fx-rename{flex:1;min-width:0;height:22px;padding:0 5px;margin-inline-start:-5px;border:0;border-radius:5px;outline:none;background:var(--bg-sunken);box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft);color:var(--text);font:13px var(--font-ui)}
.fx-rename::selection{background:color-mix(in srgb,var(--accent) 40%,transparent)}
.fx-rename::placeholder{color:var(--text-faint)}

.fx-skel{display:flex;align-items:center;gap:8px;height:var(--row-h);flex:none;padding:0 8px}
.fx-skel-ico{width:16px;height:16px;flex:none;border-radius:4px}
.fx-skel.is-nested{padding-inline-start:calc(8px + var(--depth,1)*var(--tree-indent) + 12px)}

.fx-count{display:flex;align-items:center;gap:8px;height:30px;flex:none;padding:0 8px;color:var(--text-faint);font-size:12px}

.fx-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:4px;padding:10px;align-content:start;min-height:100%}
.fx-tile{display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0;padding:8px 6px;border-radius:10px;cursor:default;user-select:none;transition:background var(--dur) var(--ease)}
.fx-tile:hover{background:var(--bg-hover)}
.fx-tile:active{background:var(--bg-active)}
.fx-tile.is-on{background:var(--accent-soft)}
.fx-tile.is-drop{background:var(--accent-soft);box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-tile.is-dim .fx-thumb,.fx-tile.is-dim .fx-tile-name{opacity:.5}
.fx-body.is-kbd:focus .fx-tile.is-cursor{box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.fx-thumb{position:relative;display:flex;align-items:center;justify-content:center;width:100%;aspect-ratio:4/3;border-radius:8px;overflow:hidden;background:var(--bg-raised)}
.fx-thumb.has-img{background:repeating-conic-gradient(var(--bg-hover) 0% 25%,var(--bg-panel) 0% 50%) 50%/14px 14px}
.fx-thumb img{width:100%;height:100%;object-fit:contain;display:block}
.fx-tile-pic{position:relative;width:100%}
.fx-tile-git{position:absolute;inset-inline-end:4px;bottom:4px;display:flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 3px;border-radius:4px;background:var(--bg-panel);font:600 10.5px/1 var(--font-mono)}
.fx-tile-name{display:-webkit-box;width:100%;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;text-align:center;font-size:12px;line-height:1.3;color:var(--text)}
.fx-tile .fx-rename{flex:none;width:100%;margin:0;text-align:center;font-size:12px}

.fx-dropzone{position:absolute;inset:6px;z-index:5;display:flex;align-items:flex-end;justify-content:center;padding-bottom:18px;border-radius:10px;box-shadow:inset 0 0 0 1.5px var(--accent);background:color-mix(in srgb,var(--accent) 7%,transparent);pointer-events:none;animation:fx-fade .12s var(--ease)}
.fx-dropzone-label{display:inline-flex;align-items:center;gap:7px;max-width:calc(100% - 24px);height:30px;padding:0 12px;border-radius:8px;background:var(--accent);color:var(--on-accent);font:600 12.5px/1 var(--font-ui);box-shadow:var(--shadow-md);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fx-dragimg{position:fixed;top:-100px;inset-inline-start:-100px;display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:7px;background:var(--accent);color:var(--on-accent);font:600 12px/1 var(--font-ui)}
.fx .mln-toast{z-index:6;display:flex;align-items:center;gap:8px}
.fx .mln-empty{min-height:100%}

/* Quick Look */
.fx-ql{position:relative;flex:none;display:flex;flex-direction:column;min-width:0;max-width:62%;border-inline-start:1px solid var(--border-subtle);background:var(--bg);animation:fx-ql-in .16s var(--ease)}
@keyframes fx-ql-in{from{opacity:0;transform:translateX(8px)}}
.fx-ql-handle{position:absolute;inset-inline-start:-4px;top:0;bottom:0;z-index:3;width:8px;cursor:col-resize;outline:none}
.fx-ql-handle::after{content:"";position:absolute;inset-inline-start:3px;top:0;bottom:0;width:2px;background:transparent;transition:background var(--dur) var(--ease)}
.fx-ql-handle:hover::after,.fx-ql-handle:active::after,.fx-ql-handle:focus-visible::after{background:var(--accent-line)}
.fx-ql-stage{position:relative;flex:1;min-height:120px;overflow:auto;background:var(--bg-panel);border-bottom:1px solid var(--border-subtle)}
.fx-ql-stage .ed-preview{padding:16px 18px}
.fx-ql-stage .ed-md{font-size:13px}
.fx-ql-stage .mln-empty{min-height:100%}
.fx-ql-skel{display:flex;flex-direction:column;gap:9px;padding:16px}
.fx-ql-code{padding:12px 14px;font:12px/18px var(--font-mono);color:var(--text);white-space:pre;tab-size:2;user-select:text;width:max-content;min-width:100%}
.fx-ql-note{padding:6px 14px 12px;color:var(--text-faint);font-size:12px}
.fx-ql-info{flex:none;padding:10px 14px 4px}
.fx-ql-title{display:flex;align-items:center;gap:7px;margin-bottom:8px;font:600 13px/1.3 var(--font-ui);color:var(--text)}
.fx-ql-title span:last-child{min-width:0;overflow-wrap:anywhere}
.fx-ql-meta{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 12px;margin:0;font-size:12px}
.fx-ql-meta dt{color:var(--text-faint)}
.fx-ql-meta dd{margin:0;min-width:0;color:var(--text-muted);overflow-wrap:anywhere;user-select:text}
.fx-ql-actions{flex:none;display:flex;gap:6px;padding:10px 14px 12px}
.fx-ql-actions .mln-btn{flex:1;height:28px;padding:0 8px;min-width:0;border-radius:8px;font-size:12px;font-weight:500}

.fx-suggest{display:flex;flex-direction:column;gap:2px;width:min(420px,90%);margin:4px 0 6px;text-align: start}
.fx-suggest__title{font-size:11.5px;font-weight:600;color:var(--text-muted);padding:0 8px 4px}
.fx-suggest__row{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border:0;border-radius:7px;background:none;color:var(--text);font:inherit;font-size:13px;text-align: start;cursor:default}
.fx-suggest__row:hover{background:var(--bg-hover,rgba(127,127,127,.12))}
.fx-suggest__name{font-weight:500;flex:none}
.fx-suggest__dir{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--text-faint);font-size:12px}

.fx-pv{position:fixed;inset:0;z-index:60;display:grid;place-items:center;padding:28px;background:rgba(0,0,0,.42);animation:fx-pv-in .14s ease-out}
@keyframes fx-pv-in{from{opacity:0}}
.fx-pv-box{display:flex;flex-direction:column;width:min(1100px,100%);height:min(820px,100%);border-radius:14px;overflow:hidden;background:var(--bg-panel);box-shadow:0 24px 70px -20px rgba(0,0,0,.6),0 0 0 .5px var(--border);outline:none}
.fx-pv-bar{display:flex;align-items:center;gap:8px;padding-block: 8px 8px; padding-inline: 14px 10px;border-bottom:1px solid var(--border-subtle);font-size:13px}
.fx-pv-name{font-weight:600;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.fx-pv-count{color:var(--text-faint);font-variant-numeric:tabular-nums;flex:none}
.fx-pv-spacer{flex:1}
.fx-pv-body{position:relative;flex:1;min-height:0;display:flex}
.fx-pv-body .fx-ql-stage{flex:1;border-bottom:0;display:flex;flex-direction:column}
.fx-pv-body .fx-ql-stage>*{flex:1;min-height:0}
/* Markdown is as tall as its text: held to the stage's height, its own clip (.ed-md) cut off everything below it. */
.fx-pv-body .fx-ql-stage>.ed-md{flex:1 0 auto}
.fx-pv-nav{position:absolute;top:50%;z-index:2;display:grid;place-items:center;width:34px;height:34px;margin-top:-17px;border:0;border-radius:50%;color:var(--text);background:var(--bg-raised);box-shadow:0 2px 10px rgba(0,0,0,.18),inset 0 0 0 .5px var(--border);opacity:.85;cursor:default}
.fx-pv-nav:hover{opacity:1}
.fx-pv-prev{inset-inline-start:10px}.fx-pv-prev svg{transform:rotate(180deg)}
.fx-pv-next{inset-inline-end:10px}
`;
