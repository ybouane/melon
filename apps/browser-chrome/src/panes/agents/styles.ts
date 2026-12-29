/**
 * Styles for the new timeline rows, banners, queue and command output (docs/TOOLS-DESIGN.md: tokens only, the Space
 * accent, 13/12px text, 4pt spacing, light and dark). The pane's base styles stay in AgentsPane.tsx.
 */
import { COMPOSER_CSS } from "./composer/Composer.js";

export const TIMELINE_CSS = `
${COMPOSER_CSS}
.ag-log-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}
.ag-log-wrap>.ag-log{flex:1;min-height:0;padding:0;overflow-y:auto;overflow-x:hidden;overflow-anchor:none}
.ag-log__pad{height:24px}
.ag-log__pad--end{height:12px}
.ag-row{padding-bottom:14px}
.ag-row--user{padding-top:12px}
.ag-row--user:first-child{padding-top:0}
.ag-row--files{padding-bottom:26px}
.ag-row--working{padding-bottom:20px}
.ag-row--live{padding-bottom:10px}
.ag-find{position:absolute;top:8px;inset-inline-end:12px;z-index:6;display:flex;align-items:center;gap:4px;max-width:calc(100% - 24px);padding-block: 4px 4px; padding-inline: 10px 4px;border-radius:10px;background:var(--bg-elevated);color:var(--text-muted);box-shadow:inset 0 0 0 .5px var(--border),var(--shadow-md);animation:ag-jump-in var(--dur) var(--ease)}
.ag-find__input{flex:1 1 180px;min-width:80px;width:200px;border:0;outline:0;background:transparent;color:var(--text);font:13px/1.4 var(--font-ui);padding:3px 2px}
.ag-find__count{flex:none;font-size:11.5px;color:var(--text-faint);font-variant-numeric:tabular-nums;padding:0 4px;white-space:nowrap}
.ag-find__more{flex:none;font-size:11.5px;white-space:nowrap}
::highlight(ag-find){background:color-mix(in srgb,var(--accent) 22%,transparent)}
::highlight(ag-find-current){background:color-mix(in srgb,var(--accent) 55%,transparent);color:var(--text)}
.ag-jump{position:absolute;left:50%;bottom:10px;z-index:5;display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:50%;background:var(--bg-elevated);color:var(--text-muted);box-shadow:inset 0 0 0 .5px var(--border),var(--shadow-md);cursor:default;transform:translateX(-50%);animation:ag-jump-in var(--dur) var(--ease);transition:background var(--dur) var(--ease),color var(--dur) var(--ease),transform var(--dur) var(--ease)}
.ag-jump:hover{background:var(--bg-hover);color:var(--text)}
.ag-jump:active{transform:translateX(-50%) scale(.94)}
.ag-jump:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line),var(--shadow-md)}
.ag-jump__dot{position:absolute;top:1px;inset-inline-end:1px;width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 2px var(--bg-elevated)}
@keyframes ag-jump-in{from{opacity:0;transform:translateX(-50%) translateY(4px)}to{opacity:1;transform:translateX(-50%)}}
.ag-earlier{display:flex;flex-direction:column;gap:8px;padding-top:16px;padding-bottom:20px}
.ag-earlier__line{width:62%;height:10px}
.ag-earlier__line--short{width:38%}
.ag-log-wrap>.ag-log .ag-log__pad:has(.ag-earlier){height:auto}

/* user row: origin badge + steer chips */
.ag-userrow{display:flex;flex-direction:column;align-items:flex-end;gap:5px}
.ag-loading{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:48px 16px;color:var(--text-muted);font-size:13px;text-align:center}
.ag-loading:not(.is-error){flex-direction:row}
.ag-loading__why{font-size:12px;color:var(--text-faint);max-width:52ch;overflow-wrap:anywhere}
.ag-answer{display:flex;flex-direction:column;gap:4px}
.ag-answer__foot{display:flex;align-items:center;gap:4px;min-height:26px}
.ag-answer__foot .ag-stamp.is-start{align-self:center}
.ag-answer__fork{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;margin-inline-start:-6px;border:0;border-radius:6px;background:none;color:var(--text-muted);opacity:0;transition:opacity .14s var(--ease),background .14s var(--ease)}
.ag-answer:hover .ag-answer__fork,.ag-answer:focus-within .ag-answer__fork{opacity:1}
.ag-answer__fork:hover{background:var(--bg-sunken);color:var(--text)}
.ag-answer__fork:active{transform:scale(.94)}
.ag-answer__fork:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
@media (hover:none){.ag-answer__fork{opacity:.85}}
.ag-stamp{font-size:11px;line-height:14px;color:var(--text-faint,var(--text-muted));font-variant-numeric:tabular-nums;opacity:0;transition:opacity .14s var(--ease)}
.ag-userrow:hover .ag-stamp,.ag-answer:hover .ag-stamp,.ag-userrow:focus-within .ag-stamp,.ag-answer:focus-within .ag-stamp{opacity:.85}
.ag-stamp.is-end{align-self:flex-end}
.ag-user__foot{display:flex;align-items:center;justify-content:flex-end;gap:4px;align-self:flex-end;height:22px}
.ag-user__foot .ag-copy--user{margin:0;align-self:center}
.ag-user__foot .ag-stamp{line-height:22px}
.ag-stamp.is-start{align-self:flex-start}
.ag-origin{font-size:11.5px;color:var(--text-faint)}
.ag-steers{display:flex;flex-direction:column;align-items:flex-end;gap:4px;max-width:100%}
.ag-steer{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-height:22px;padding:0 8px;border-radius:11px;background:var(--bg-sunken);font-size:12px;color:var(--text-muted)}
.ag-steer__label{font-weight:600;color:var(--accent-text);white-space:nowrap}
.ag-steer.is-unread .ag-steer__label,.ag-steer.is-requeued .ag-steer__label{color:var(--warning)}
.ag-steer__text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* work groups */
.ag-work--bare{gap:0}
/* an earlier attempt (/rewind): folded and quiet */
.ag-earlier .ag-work__summary{color:var(--text-faint)}
.ag-earlier__list{opacity:.72}
.ag-earlier__msg{display:flex;gap:8px;align-items:baseline;min-width:0;padding:3px 0;font-size:12.5px;color:var(--text-muted)}
.ag-earlier__who{flex:none;font-weight:600;color:var(--text-faint);font-size:11.5px}
.ag-earlier__text{min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;white-space:pre-wrap;text-decoration:line-through;text-decoration-color:var(--border)}
/* importing a picked-up session's history */
.ag-import{display:flex;flex-direction:column;gap:5px;padding:8px 0 2px}
.ag-import__line{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted)}
.ag-import__line.is-error{color:var(--danger)}
.ag-import__retry{margin-inline-start:auto}
.ag-import__bar{position:relative;height:3px;border-radius:2px;background:var(--bg-sunken);overflow:hidden}
.ag-import__bar>span{position:absolute;inset:0 auto 0 0;background:var(--accent);border-radius:2px;transition:width 160ms var(--ease)}
.ag-import__bar.is-indeterminate>span{width:30%;animation:ag-import-slide 1.2s var(--ease) infinite}
@keyframes ag-import-slide{0%{inset-inline-start:-30%}100%{inset-inline-start:100%}}
/* "Running in Claude Code" on an earlier session */
.ag-native__held{display:inline-flex;align-items:center;gap:5px;color:var(--text-muted);white-space:nowrap}
.ag-native__held::before{content:"";width:6px;height:6px;border-radius:3px;background:var(--text-faint)}
.ag-native__held.is-running::before{background:var(--success)}
.ag-work__live{background:linear-gradient(90deg,var(--text-muted) 0%,var(--text) 45%,var(--text-muted) 90%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:ag-shimmer 1.8s linear infinite}
.ag-step__time{margin-inline-start:auto;color:var(--text-faint);font-size:11.5px;font-variant-numeric:tabular-nums;flex:none}
.ag-step__dim{color:var(--text-faint);font-size:11.5px;white-space:nowrap;flex:none}
.ag-step__stop{flex:none;font-size:12px}
.ag-step__meta{color:var(--text-faint);font-size:11.5px;margin:2px 0 4px}
.ag-step__note{color:var(--text-muted);font-size:12.5px;margin:2px 0 6px;white-space:pre-wrap}
.ag-step--sub>.ag-step__row .ag-step__verb{font-weight:600}
.ag-sub__kids{display:flex;flex-direction:column;padding-inline-start:10px;border-inline-start:1px solid var(--border-subtle);margin-block: 2px 4px; margin-inline: 6px 0}
.ag-code--cmd{color:var(--text)}
.ag-code__prompt{color:var(--text-faint);user-select:none}
.ag-elapsed{font-variant-numeric:tabular-nums}

/* live command output (ANSI) */
.ag-cmdout{margin:4px 0;max-height:260px;overflow:auto;padding:8px 10px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 .5px var(--border-subtle);font:12px/1.45 var(--font-mono);color:var(--text);white-space:pre-wrap;overflow-wrap:anywhere}
.ag-cmdout--wait{color:var(--text-faint);font:12px/1.45 var(--font-ui);padding:4px 2px;background:none;box-shadow:none}
.ag-cmdout__line{min-height:1.45em}
.ag-ansi-b{font-weight:700}.ag-ansi-d{opacity:.65}.ag-ansi-i{font-style:italic}.ag-ansi-u{text-decoration:underline}
.ag-ansi-fg0,.ag-ansi-fg8{color:var(--ansi-black)}.ag-ansi-fg1,.ag-ansi-fg9{color:var(--ansi-red)}.ag-ansi-fg2,.ag-ansi-fg10{color:var(--ansi-green)}.ag-ansi-fg3,.ag-ansi-fg11{color:var(--ansi-yellow)}
.ag-ansi-fg4,.ag-ansi-fg12{color:var(--ansi-blue)}.ag-ansi-fg5,.ag-ansi-fg13{color:var(--ansi-magenta)}.ag-ansi-fg6,.ag-ansi-fg14{color:var(--ansi-cyan)}.ag-ansi-fg7,.ag-ansi-fg15{color:var(--ansi-white)}
.ag-ansi-bg1,.ag-ansi-bg9{background:var(--diff-del-bg)}.ag-ansi-bg2,.ag-ansi-bg10{background:var(--diff-add-bg)}.ag-ansi-bg3,.ag-ansi-bg11{background:color-mix(in srgb,var(--warning) 16%,transparent)}
.ag-ansi-bg4,.ag-ansi-bg12,.ag-ansi-bg5,.ag-ansi-bg13,.ag-ansi-bg6,.ag-ansi-bg14{background:var(--accent-soft)}.ag-ansi-bg0,.ag-ansi-bg8,.ag-ansi-bg7,.ag-ansi-bg15{background:var(--bg-active)}

/* todo row */
.ag-todo{display:flex;flex-direction:column}
.ag-todo .ag-work__head{gap:7px}
.ag-todo__bar{flex:none;width:56px;height:4px;border-radius:2px;background:var(--bg-active);overflow:hidden;margin-inline-start:8px}
.ag-todo__bar>span{display:block;height:100%;background:var(--accent);border-radius:2px;transition:width var(--dur) var(--ease)}
.ag-todo .ag-plan{margin-block: 6px 0; margin-inline: 18px 0}

/* live: what is happening now */
.ag-live{display:flex;flex-direction:column;gap:6px;padding-block: 2px 0; padding-inline: 6px 0}
.ag-live__action{display:flex;align-items:center;gap:8px;font-size:12.5px;min-width:0}
.ag-live__label{font-weight:500;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ag-live__time{color:var(--text-faint);font-size:11.5px;font-variant-numeric:tabular-nums;flex:none}
.ag-live__thinking{display:flex;align-items:center;gap:8px;font-size:12.5px}
.ag-live__thought{display:flex;flex-direction:column;gap:4px}
.ag-live__lines{border-inline-start:2px solid var(--border);padding-inline-start:10px;margin-inline-start:5px;color:var(--text-muted);font-size:12.5px;line-height:1.5;max-height:calc(4 * 1.5em);overflow:hidden}
.ag-live__lines.is-clipped{-webkit-mask-image:linear-gradient(to top,transparent,#000 1.2em);mask-image:linear-gradient(to top,transparent,#000 1.2em)}
.ag-live__lines>div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-working__phase{color:var(--text-muted);display:inline-flex;align-items:center;gap:6px}
.ag-waiting{flex-wrap:wrap;row-gap:4px}
.ag-waiting__list{display:flex;flex-wrap:wrap;gap:6px;flex-basis:100%;min-width:0}
.ag-waiting__task{font-size:11.5px;color:var(--text-muted);background:var(--bg-raised);border-radius:6px;padding:2px 8px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-shadow:inset 0 0 0 .5px var(--border)}
.ag-working__phase::before{content:"";width:3px;height:3px;border-radius:50%;background:var(--text-faint)}

/* dividers */
.ag-divider{display:flex;align-items:center;gap:10px;color:var(--text-faint);font-size:11.5px;margin:4px 0}
.ag-divider::before,.ag-divider::after{content:"";flex:1;height:1px;background:var(--border-subtle)}
.ag-divider--external{color:var(--text-muted)}

/* ThreadNow + banners */
.ag-now{display:flex;align-items:center;gap:7px;height:26px;padding:0 14px;font-size:12px;color:var(--text-muted);border-bottom:1px solid var(--border-subtle);flex:none;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.ag-now__dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--text-faint)}
.ag-now.is-needs{color:var(--text)}
.ag-now.is-needs .ag-now__dot{background:var(--warning)}
.ag-now.is-busy .ag-now__dot{background:var(--accent)}
.ag-now.is-external .ag-now__dot{background:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.ag-banners{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}
.ag-banner{display:flex;align-items:center;gap:12px;padding-block: 9px 9px; padding-inline: 12px 10px;border-radius:12px;background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border);font-size:12.5px}
.ag-banner.is-accent{box-shadow:inset 0 0 0 1px var(--accent-line);background:color-mix(in srgb,var(--accent) 6%,var(--bg-raised))}
.ag-banner.is-warn{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warning) 40%,transparent)}
.ag-banner.is-danger{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 40%,transparent)}
.ag-banner__body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.ag-banner__title{display:flex;align-items:center;gap:7px;font-weight:600;color:var(--text)}
.ag-banner__detail{color:var(--text-muted);font-size:12px}
.ag-banner__cmd{display:inline-flex;align-items:center;gap:6px}
.ag-banner__cmd code{font:12px/1.4 var(--font-mono);background:var(--bg-sunken);padding:1px 6px;border-radius:5px}
.ag-banner__actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;flex:none;max-width:60%}
.ag-banner__btn{height:26px;padding:0 10px;font-size:12px}
.ag-copy--inline{position:static;opacity:1}

/* subagent bar */
.ag-subbar{display:flex;flex-direction:column;gap:2px;padding:0 2px 6px;border-bottom:1px solid var(--border-subtle);margin-bottom:4px}
.ag-subbar__item{display:flex;align-items:center;gap:8px;min-height:24px;font-size:12px;min-width:0}
.ag-subbar__name{font-weight:600;color:var(--text);white-space:nowrap}
.ag-subbar__what{flex:1;min-width:0;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-subbar__dim{color:var(--text-faint);font-size:11.5px;white-space:nowrap;font-variant-numeric:tabular-nums}

/* queue strip */
.ag-queue__item:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line);border-radius:6px}
.ag-queue__edit{flex:1;min-width:0;height:24px;border:0;border-radius:6px;padding:0 6px;background:var(--bg-sunken);color:var(--text);font:12.5px var(--font-ui);outline:none;box-shadow:inset 0 0 0 1px var(--accent-line)}
.ag-queue__move{display:inline-flex;gap:0}
.ag-queue__move .ag-icon{width:22px;height:22px}
.ag-queue__paused{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--warning);padding:2px 0}

/* diffs (@pierre/diffs) */
.ag-diffview{display:flex;flex-direction:column;gap:6px;margin:6px 0}
.ag-diffview__mode{align-self:flex-end}
.ag-pdiff{display:flex;flex-direction:column;gap:8px;border-radius:8px;overflow:hidden}
/* user message: rendered markdown, attached files */
/* A reply's own inline styles can't draw outside it (safeHtml.ts). */
.ag-prose{clip-path:inset(-3px)}
.ag-user__bubble.is-rich{white-space:normal}
.ag-user__bubble.is-rich .ag-say{position:static}
.ag-user__bubble.is-rich .ag-prose>:first-child>:first-child{margin-top:0}
.ag-user__bubble.is-rich .ag-prose>:last-child>:last-child{margin-bottom:0}
.ag-user__files{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.ag-user__file{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:8px;background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border);font-size:12px;color:var(--text-muted)}
/* attachments: a pasted text file */
.ag-attach--file{width:auto!important;padding-block: 0 0; padding-inline: 10px 26px}
.ag-attach__file{display:inline-flex;align-items:center;gap:6px;height:100%;font-size:12px;color:var(--text)}
.ag-attach__name{white-space:nowrap}
.ag-attach__size{color:var(--text-faint)}
.ag-plancard{margin:0}
`;
