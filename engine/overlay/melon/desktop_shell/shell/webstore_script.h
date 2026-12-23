// The Chrome Web Store page script (a copy of the one in the macOS engine, melon_engine.mm): it renames "Add to Chrome",
// force-enables it, hides the "Switch to Chrome" upsell and leaves a real click's request for WebStoreHook to collect.
#ifndef MELON_DESKTOP_SHELL_SHELL_WEBSTORE_SCRIPT_H_
#define MELON_DESKTOP_SHELL_SHELL_WEBSTORE_SCRIPT_H_

namespace melon {

inline constexpr char kWebStoreInjectionJS[] = R"JS(
(function(){
  // window.__melonExtInstalled is set by the engine just before this runs: true → the page's extension
  // is already installed, so the control becomes "Remove extension" (click uninstalls); false → install.
  function removeMode(){ return window.__melonExtInstalled === true; }
  function targetLabel(){ return removeMode() ? 'Remove extension' : 'Add to Melon'; }
  function extId(){
    var m = location.pathname.match(/\/detail\/[^\/]+\/([a-p]{32})/);
    if (m) return m[1];
    var m2 = location.pathname.match(/([a-p]{32})/);
    return m2 ? m2[1] : null;
  }
  function signal(id){
    if (!id) return;
    window.__melonStoreAsk = { action: removeMode() ? 'remove' : 'install', id: id };
  }
  function looksLikeInstall(el){
    if (!el) return false;
    var t = ((el.getAttribute && (el.getAttribute('aria-label')||'')) + ' ' +
             (el.textContent||'')).toLowerCase();
    return /add to chrome|add to melon|remove extension|install|añadir|ajouter|hinzufügen|追加|添加|추가/.test(t);
  }
  // (1) Rename every "Add to Chrome" -> "Add to Melon" and (2) hide the "Switch to Chrome to install…"
  // upsell. CWS is a web-components app, so the controls live inside OPEN shadow roots that a plain
  // document.querySelectorAll can't reach — we walk every element AND descend into element.shadowRoot
  // (deepEls). Runs on load + every DOM mutation + a short hydration poll (shadow mutations don't fire
  // the document observer).
  var pending = false;
  function isInstallText(t){ return /add to (chrome|melon)|remove extension/.test(t); }
  function deepEls(root, acc){
    acc = acc || [];
    var all; try { all = root.querySelectorAll('*'); } catch(e){ return acc; }
    for (var i=0;i<all.length;i++){ var el = all[i]; acc.push(el); if (el.shadowRoot) deepEls(el.shadowRoot, acc); }
    return acc;
  }
  function rewrite(){
    pending = false;
    var els = deepEls(document);
    for (var i=0;i<els.length;i++){
      var el = els[i];
      // Rename: a leaf "Add to Chrome" (or our prior label) → "Add to Melon" / "Remove extension".
      if (el.children.length === 0) {
        var tx = (el.textContent||'').trim();
        if (/^(add to chrome|add to melon|remove extension)$/i.test(tx) && tx.toLowerCase() !== targetLabel().toLowerCase())
          el.textContent = targetLabel();
      }
      var al = el.getAttribute && el.getAttribute('aria-label');
      if (al && /add to chrome/i.test(al)) el.setAttribute('aria-label', al.replace(/add to chrome/ig, targetLabel()));
      // Force-ENABLE the install control: CWS renders "Add to Chrome" but disables it for browsers it
      // can't drive via chrome.webstorePrivate. Melon installs via the engine's keyless CRX path on
      // click (the capture-phase listener below), so strip the disabled state so the click can fire.
      var tag0 = (el.tagName||'').toLowerCase();
      var role0 = el.getAttribute && (el.getAttribute('role')||'');
      if ((tag0==='button' || tag0==='a' || role0==='button') && looksLikeInstall(el)) {
        try {
          el.removeAttribute('disabled');
          el.removeAttribute('aria-disabled');
          el.disabled = false;
          el.style.setProperty('pointer-events','auto','important');
          el.style.setProperty('opacity','1','important');
          el.style.setProperty('cursor','pointer','important');
        } catch(e){}
      }
      // Hide the Switch-to-Chrome banner: a short element carrying the phrase; climb to the smallest
      // still-short container so the whole pill (icon + text) goes, never up to a node wrapping the page.
      if (!el.__melonHidden) {
        var t = (el.textContent||'').trim().toLowerCase();
        if (t.length <= 160 && (/switch to chrome/.test(t) || /install extensions and themes/.test(t)) && !isInstallText(t)) {
          var node = el;
          // Never up to a container that also holds the extension's own header (its name or the install button).
          while (node.parentElement) {
            var pt = (node.parentElement.textContent||'').trim().toLowerCase();
            if (pt.length > 220 || pt.length > t.length + 60 || isInstallText(pt)) break;
            node = node.parentElement;
          }
          node.style.setProperty('display','none','important');
          node.__melonHidden = true;
        }
      }
    }
  }
  // The "Switch to Chrome?" card (Get Chrome / Don't use Chrome) is a Google frame over the top right of the page, on top of
  // the install control; its text can't be read (another origin), so a small visible frame up there goes. It can arrive
  // late, so this runs on its own light timer for as long as the page is open.
  function hideCard(){
    var fs = document.querySelectorAll('iframe');
    for (var i=0;i<fs.length;i++){
      try {
        // Its wrapper is as big as the frame and takes the clicks even once the frame is gone, so it goes with it.
        var box = fs[i].parentElement;
        var wrap = box && box !== document.body && box.children.length === 1 && !(box.textContent||'').trim();
        var fr = (wrap ? box : fs[i]).getBoundingClientRect();
        if (fr.width > 150 && fr.width < 560 && fr.height > 60 && fr.height < 360 && fr.top < 260 && fr.right > window.innerWidth - 640) {
          fs[i].style.setProperty('display','none','important');
          if (wrap) box.style.setProperty('display','none','important');
        }
      } catch(e){}
    }
  }
  function schedule(){ if (!pending){ pending=true; requestAnimationFrame(rewrite); } }
  window.__melonStoreRefresh = schedule;
  // Always re-scan on (re)injection — DidFinishNavigation re-runs this script on SPA route changes.
  rewrite();
  hideCard();
  // Restart a fresh hydration poll on EVERY (re)injection. An SPA route change to a new detail page
  // renders its install button into shadow DOM *after* the navigation commits, and shadow-root
  // mutations don't fire the document observer — so without a per-navigation poll the button on a
  // page reached by in-app navigation is never taken over (the user had to refresh). The poll is
  // stored on window so re-injection cancels the previous one (no pile-up across rapid navigations).
  (function(){
    if (window.__melonStorePoll) { clearInterval(window.__melonStorePoll); }
    var ticks = 0;
    window.__melonStorePoll = setInterval(function(){
      rewrite();
      if (++ticks > 30) { clearInterval(window.__melonStorePoll); window.__melonStorePoll = null; }
    }, 400);
  })();
  if (window.__melonWebStoreHooked) return;   // one-time: observer + click bridge.
  window.__melonWebStoreHooked = true;
  setInterval(hideCard, 500);
  try { new MutationObserver(schedule).observe(document.documentElement, {childList:true, subtree:true, characterData:true}); } catch(e){}
  document.addEventListener('click', function(ev){
    if (!ev.isTrusted) return;   // a click the page made itself is not the user's
    var el = ev.target;
    for (var i=0; i<6 && el; i++, el = el.parentElement) {
      var role = el.getAttribute && (el.getAttribute('role')||'');
      var tag = (el.tagName||'').toLowerCase();
      if (tag === 'button' || tag === 'a' || role === 'button') {
        if (looksLikeInstall(el)) {
          // We own install/remove — stop CWS's own (broken, webstorePrivate-based) handler so it can't
          // pop an error, then ask Melon to install (or uninstall). The button changes once it has.
          try { ev.preventDefault(); ev.stopImmediatePropagation(); } catch(e){}
          signal(extId());
          return;
        }
      }
    }
  }, true);
})();
)JS";

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_WEBSTORE_SCRIPT_H_
