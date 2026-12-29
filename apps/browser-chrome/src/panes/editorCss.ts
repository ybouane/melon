/** Styles for the Editor tool. Previews live in filePreview.tsx; popovers, banners and the path bar in filesCss.ts. */
export const EDITOR_CSS = `
.ed-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);container:edroot/size}
.ed-crumbbar{display:flex;align-items:center;gap:8px;height:34px;flex:none;padding:0 8px;border-bottom:1px solid var(--border-subtle)}
.ed-crumbbar .fx-path{font-size:12px}
.ed-crumbbar .fx-crumb{font-size:12px;font-weight:400;padding:0 5px}
.ed-crumbbar .fx-crumb.is-current{font-weight:500}
.ed-crumbbar .fx-crumb .fx-svg{width:14px;height:14px}
.ed-dirty{flex:none;width:7px;height:7px;margin-inline-start:2px;border-radius:50%;background:var(--accent);animation:ed-dirty-in .14s var(--ease)}
@keyframes ed-dirty-in{from{transform:scale(0);opacity:0}}
.ed-crumbbar .mln-segmented{flex:none;padding:2px}
.ed-crumbbar .mln-segmented button{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:6px;font-weight:500}
.ed-crumbbar .mln-segmented button:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.ed-crumbbar .mln-segmented button:active{background:var(--bg-active)}
@container edroot (max-width:520px){.ed-seg-label{display:none}.ed-crumbbar .mln-segmented button{padding:0 7px}}

.ed-body{flex:1;min-height:0;position:relative;overflow:hidden}
.ed-grid{position:absolute;inset:0;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
.ed-grid.split{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.ed-pane-code{position:relative;min-width:0;min-height:0;overflow:hidden}
.ed-grid.preview .ed-pane-code{display:none}
.ed-pane-prev{position:relative;min-width:0;overflow:auto;background:var(--bg)}
.ed-grid.split .ed-pane-prev{border-inline-start:1px solid var(--border-subtle)}
/* Split Markdown: the source's cursor block, a selection found in the preview, and one made in the preview, in the source. */
.ed-grid.split .ed-md [data-source-line]{border-radius:4px;transition:background-color .16s var(--ease),box-shadow .16s var(--ease)}
.ed-grid.split .ed-md .md-sync-cursor{background-color:color-mix(in srgb,var(--accent) 6%,transparent);box-shadow:0 0 0 5px color-mix(in srgb,var(--accent) 6%,transparent)}
.ed-grid.split .ed-md .md-sync-block{background-color:color-mix(in srgb,var(--accent) 13%,transparent);box-shadow:0 0 0 5px color-mix(in srgb,var(--accent) 13%,transparent)}
.ed-grid.split .ed-md tr.md-sync-cursor,.ed-grid.split .ed-md tr.md-sync-block{box-shadow:none}
::highlight(md-sync-sel){background-color:color-mix(in srgb,var(--accent) 26%,transparent);color:inherit}
.ed-sync-src{background-color:color-mix(in srgb,var(--accent) 20%,transparent);border-radius:2px}

.ed-skel{position:absolute;inset:0;display:flex;flex-direction:column;gap:8px;padding-block: 16px 16px; padding-inline: 58px 16px;overflow:hidden}
.ed-skel .mln-skeleton{height:11px}

/* Status footer */
.ed-status{display:flex;align-items:center;gap:1px;height:28px;flex:none;padding:0 6px;border-top:1px solid var(--border-subtle);background:var(--bg);color:var(--text-muted);font-size:12px;user-select:none}
@container edroot (max-height:220px){.ed-status{display:none}}
.ed-spacer{flex:1;min-width:0}
.ed-stat{display:inline-flex;align-items:center;gap:5px;height:26px;min-width:26px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:inherit;font:12px/1 var(--font-ui);white-space:nowrap;cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ed-git__dot{width:7px;height:7px;border-radius:50%;background:var(--warning)}
.ed-git.is-untracked .ed-git__dot,.ed-git.is-added .ed-git__dot{background:var(--success)}
.ed-git.is-deleted .ed-git__dot,.ed-git.is-conflicted .ed-git__dot{background:var(--danger)}
.ed-git.is-renamed .ed-git__dot{background:var(--accent-text)}
.ed-git__add{color:var(--success);font-variant-numeric:tabular-nums}
.ed-git__del{color:var(--danger);font-variant-numeric:tabular-nums}
button.ed-stat:hover,button.ed-stat.is-open{background:var(--bg-hover);color:var(--text)}
button.ed-stat:active{background:var(--bg-active)}
button.ed-stat:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.ed-stat.is-static{cursor:default}
.ed-prob{display:inline-flex;align-items:center;gap:4px}
.ed-prob.is-err{color:var(--danger)}
.ed-prob.is-warn{color:var(--warning)}
.ed-lsp-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--text-faint)}
.ed-lsp-dot.is-ready{background:var(--success)}
.ed-lsp-dot.is-starting{background:var(--warning);animation:ed-pulse 1.1s ease-in-out infinite}
.ed-lsp-dot.is-error{background:var(--danger)}
@keyframes ed-pulse{50%{opacity:.35}}
@container edroot (max-width:560px){.ed-hide-narrow{display:none}}
@container edroot (max-width:420px){.ed-hide-tiny{display:none}}

.ed-lang-filter{position:sticky;top:-5px;z-index:1;padding:0 0 5px;margin-bottom:2px;background:var(--bg-raised)}
.ed-lang-filter .mln-input{height:28px;padding:0 8px;border-radius:7px;font-size:12.5px}
.ed-peek{max-width:340px}

/* Monaco's own chrome, so its popups read as part of the kit */
.ed-root .monaco-editor .suggest-widget,.ed-root .monaco-hover{border-radius:9px;overflow:hidden}
.ed-root .monaco-editor .find-widget{border-radius:0 0 9px 9px;box-shadow:var(--shadow-md)}
.ed-root .monaco-editor .scrollbar .slider{border-radius:6px}
.ed-root .context-view .monaco-scrollable-element{--vscode-cornerRadius-large:9px;--vscode-shadow-lg:var(--shadow-md)}

.ed-suggest{display:flex;flex-direction:column;gap:2px;width:min(440px,90%);margin:4px 0 6px;text-align: start}
.ed-suggest__title{font-size:11.5px;font-weight:600;color:var(--text-muted);padding:0 8px 4px}
.ed-suggest__row{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border:0;border-radius:7px;background:none;color:var(--text);font:inherit;font-size:13px;text-align: start;cursor:default}
.ed-suggest__row:hover{background:var(--bg-hover,rgba(127,127,127,.12))}
.ed-suggest__name{font-weight:500;flex:none}
.ed-suggest__dir{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--text-faint);font-size:12px}
`;
