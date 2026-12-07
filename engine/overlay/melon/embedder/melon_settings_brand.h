// Copyright 2026 The Melon Authors. All rights reserved.
// Licensed under the Apache License, Version 2.0.

#ifndef MELON_EMBEDDER_MELON_SETTINGS_BRAND_H_
#define MELON_EMBEDDER_MELON_SETTINGS_BRAND_H_

namespace melon {

// Brands chrome://settings as Melon and trims its Google sections; injected once the page has loaded (macOS
// engine and the Windows shell). Bounded passes, no MutationObserver: settings' init mutation firehose would hang it.
inline constexpr char16_t kSettingsBrandJS[] = uR"MELONJS(
(function(){
  if (window.__melonSettingsBranded) return;
  window.__melonSettingsBranded = true;
  function hit(s){ return s.indexOf('Chromium') >= 0 || s.indexOf('Google Chrome') >= 0; }
  function rebrand(s){ return s.split('Google Chrome').join('Melon').split('Chromium').join('Melon'); }
  function walkText(root){
    if (!root) return;
    var tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var hits = [], n;
    while ((n = tw.nextNode())) { if (hit(n.nodeValue)) hits.push(n); }
    for (var i = 0; i < hits.length; i++) hits[i].nodeValue = rebrand(hits[i].nodeValue);
    var els = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (var j = 0; j < els.length; j++) if (els[j].shadowRoot) walkText(els[j].shadowRoot);
  }
  // Sections Melon owns (so chrome://settings must not duplicate them) or that don't apply in Mode B:
  //   - You and Google / Sync / Google services  → Melon is ungoogled, no Google account.
  //   - Search engine                            → Melon's own omnibox + Settings pick the engine.
  //   - Appearance                               → Melon controls theme/accent (per-Space) in Melon Settings.
  //   - On startup                               → Melon owns session restore (its own tabs/spaces).
  // Matched by the settings-section's section attribute when present, else its page-title attribute (a
  // single cheap attribute read -- NOT the subtree textContent, which is large and crashes the renderer
  // when re-read each frame). The matching `section` ids and the left-nav route hrefs are kept in sync.
  var HIDE_SECTION = { people:1, googleServices:1, syncSetup:1, search:1, appearance:1, onStartup:1 };
  var HIDE_TITLE = ['You and Google','Google services','Sync and Google','Search engine','Appearance','On startup'];
  function titleHidden(t){ for (var h = 0; h < HIDE_TITLE.length; h++) if (t.indexOf(HIDE_TITLE[h]) >= 0) return true; return false; }
  function hideSections(root){
    if (!root || !root.querySelectorAll) return;
    var secs = root.querySelectorAll('settings-section');
    for (var i = 0; i < secs.length; i++) {
      var attr = secs[i].getAttribute('section') || '';
      var title = secs[i].getAttribute('page-title') || secs[i].getAttribute('pageTitle') || '';
      if (HIDE_SECTION[attr] || titleHidden(title)) secs[i].style.display = 'none';
    }
    // Hide the matching left-nav rows by their route href (cheap; no textContent reads).
    var navs = root.querySelectorAll('a[href$="/people"],a[href$="/googleServices"],a[href$="/syncSetup"],' +
                                     'a[href$="/search"],a[href$="/appearance"],a[href$="/onStartup"]');
    for (var k = 0; k < navs.length; k++) navs[k].style.display = 'none';
    var els = root.querySelectorAll('*');
    for (var j = 0; j < els.length; j++) if (els[j].shadowRoot) hideSections(els[j].shadowRoot);
  }
  function apply(){ try { walkText(document.documentElement); hideSections(document.documentElement); if (hit(document.title)) document.title = rebrand(document.title); } catch (e) {} }
  // A few bounded passes as the settings SPA renders its sections asynchronously. NO MutationObserver:
  // settings fires a continuous mutation firehose during init, and re-walking the deep shadow DOM on every
  // frame (with textContent reads + console logging) hangs and crashes the renderer.
  [0, 250, 700, 1500, 3000].forEach(function(d){ setTimeout(apply, d); });
})();
)MELONJS";

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_SETTINGS_BRAND_H_
