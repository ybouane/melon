#!/usr/bin/env bash
# Click through the first-run guide of a Melon started by start.sh (skips the telemetry, import and sign-in steps).
D="$(dirname "$0")/.."
c() { node "$D/drive.mjs" eval "(()=>{const b=[...document.querySelectorAll('button:not([disabled])')].find(b=>b.textContent.trim()==='$1'); b&&b.click(); return !!b})()" >/dev/null; sleep 1.5; }
c "Get Started"; c Continue
node "$D/drive.mjs" eval 'document.querySelector("input[type=checkbox]")?.click()' >/dev/null; sleep 1
c "Agree and Continue"; c Continue; c Skip; c "Continue without syncing"; c "Start Browsing"
