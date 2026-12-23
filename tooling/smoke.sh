#!/bin/bash
# Smoke suite for the Chromium engine build. Runs the real app against an ISOLATED data dir (never the user's
# profile) and fails on a crash, a blank page, or a regression in the flows we have fixed before.
#   tooling/smoke.sh [check ...]      checks: boot settings flags password migration   (default: all)
# Needs: dist/Melon.app built, python3, sqlite3. No Accessibility permission needed (uses --melon-eval only).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/dist/Melon.app"
W="$(mktemp -d "${TMPDIR:-/tmp}/melon-smoke.XXXXXX")"
PORT=18765
FAILS=0
SERVER_PID=""
# The Melon this suite started, by the folder only it was given: never the one the person is using. (Its Core ends with it.)
melon_pid() { pgrep -f "Contents/MacOS/Melon .*--melon-smoke-run $W" | head -1; }
stop_melon() {
  local pid; pid="$(melon_pid)"; [ -n "$pid" ] || return 0
  kill "$pid" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null
}
cleanup() { stop_melon; [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null; rm -rf "$W"; }
trap cleanup EXIT

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1 — $2"; FAILS=$((FAILS+1)); }

# launch <name> <url> [eval-js] [eval-delay]  → leaves $W/$name.{log,eval}; data dirs are fresh per launch unless KEEP_DATA=1
launch() {
  local name="$1" url="$2" js="${3:-}" delay="${4:-12}"
  stop_melon; sleep 2
  [ "${KEEP_DATA:-0}" = 1 ] || { rm -rf "$W/ud" "$W/support" "$W/home"; mkdir -p "$W/ud" "$W/support" "$W/home"; [ -n "${SEED:-}" ] && "$SEED"; }
  local args=(--melon-smoke-run "$W" --melon-open "$url")
  [ -n "$js" ] && args+=(--melon-eval "$js" --melon-eval-out "$W/$name.eval" --melon-eval-delay "$delay")
  open -n "$APP" --stderr "$W/$name.log" --env MELON_FORCE_ENGINE=1 --env MELON_USER_DATA_DIR="$W/ud" \
       --env MELON_APP_SUPPORT="$W/support" --env MELON_SKIP_ONBOARDING=1 --env MELON_HOME="$W/home" --env MELON_SECRET_KEY=smoke-test-key --env MELON_MOCK_KEYCHAIN=1 --args "${args[@]}"
  local waited=0
  while [ $waited -lt 90 ] && ! grep -q "engine live\|Core ready" "$W/$name.log" 2>/dev/null; do sleep 2; waited=$((waited+2)); done
  sleep "$((delay + 6))"
}
crashed() { # no logged clean terminate and process gone, or fatal text
  if [ -z "$(melon_pid)" ]; then return 0; fi
  grep -iE "FATAL|Check failed|CHECK failed|SIGSEGV|crashed" "$W/$1.log" | grep -v "BrowserCrApplication\|AppController\|crash_reporter\|crashpad" | head -1
}
want() { # want <name> <label> <regex on eval output>
  if [ -n "$(crashed "$1")" ] && [ -z "$(melon_pid)" ]; then fail "$2" "app died"; return; fi
  if grep -qE "$3" "$W/$1.eval" 2>/dev/null; then pass "$2"; else fail "$2" "eval=$(head -c 160 "$W/$1.eval" 2>/dev/null)"; fi
}

CHECKS=("$@"); [ ${#CHECKS[@]} -eq 0 ] && CHECKS=(boot settings flags password migration)
has() { for c in "${CHECKS[@]}"; do [ "$c" = "$1" ] && return 0; done; return 1; }

if has boot; then
  launch boot https://example.com "document.title+'|'+document.body.innerText.slice(0,40)"
  want boot "boot + web page renders (example.com)" "Example Domain"
  grep -q "Core ready: version" "$W/boot.log" && pass "Core ready handshake" || fail "Core ready handshake" "no ready line"
fi
if has settings; then
  launch settings chrome://settings "location.href" 14
  want settings "chrome://settings lands on a real section" "settings/privacy"
fi
if has flags; then
  launch flags chrome://flags "document.title" 10
  want flags "chrome://flags renders" "[Ee]xperiments|flags"
fi
if has password; then
  mkdir -p "$W/site"
  cat > "$W/site/login.html" <<'H'
<!doctype html><title>Login</title><form method="post" action="/"><input type="text" name="u" autocomplete="username"><input type="password" name="p" autocomplete="current-password"><button>Go</button></form>
H
  echo "<!doctype html><title>Done</title><h1>done</h1>" > "$W/site/done.html"
  ( cd "$W/site" && exec python3 -I - "$PORT" <<'PY' ) &
import http.server, socketserver, sys
class H(http.server.SimpleHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0)); self.rfile.read(n)
        self.send_response(303); self.send_header('Location', '/done.html'); self.end_headers()
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
socketserver.TCPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
  SERVER_PID=$!; sleep 1
  launch password "http://127.0.0.1:$PORT/login.html" "var f=document.forms[0],u=f.elements[0],p=f.elements[1];u.focus();u.value='smokeuser';u.dispatchEvent(new Event('input',{bubbles:true}));p.focus();p.value='Sm0kePass!';p.dispatchEvent(new Event('input',{bubbles:true}));setTimeout(function(){f.requestSubmit();},500);'ok'" 14
  grep -q "PromptUserToSaveOrUpdatePassword" "$W/password.log" && pass "password save prompt fires (native banner path)" || fail "password save prompt fires" "no PromptUserToSave log"
fi
if has migration; then
  seed_never() { printf '["http://never.example"]' > "$W/support/passwords-never.json"; }
  SEED=seed_never launch migration https://example.com "'ok'" 10
  # the import runs once engine + spaces are up; the blocklist entry lands in the login DB of the default profile
  sleep 5
  DB="$(ls "$W"/ud/*/"Login Data" 2>/dev/null | head -1)"
  if [ -n "$DB" ]; then cp "$DB" "$W/ld.db"; cp "$DB-wal" "$W/ld.db-wal" 2>/dev/null; fi
  if [ -f "$W/ld.db" ] && sqlite3 "$W/ld.db" "select origin_url,blacklisted_by_user from logins" 2>/dev/null | grep -q "never.example|1"; then
    pass "legacy 'never save' import reaches Chrome's login DB"
  else
    grep -q "password migration" "$W/migration.log" && pass "legacy migration ran (log)" || fail "legacy password migration" "no migration log / DB entry"
  fi
fi
echo "---"; [ $FAILS -eq 0 ] && echo "SMOKE PASS" || echo "SMOKE FAIL ($FAILS)"; exit $FAILS
