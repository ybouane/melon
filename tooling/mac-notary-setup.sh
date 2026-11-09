#!/bin/zsh
# One-shot macOS signing + notarization for Melon, run by the owner in Terminal on the Mac:
#   zsh tooling/mac-notary-setup.sh               # build, sign, notarize, staple, verify, then upload + stage it
#   zsh tooling/mac-notary-setup.sh --skip-build  # upload + stage what dist/release/<version>/ already holds
#   zsh tooling/mac-notary-setup.sh --dry-run     # build + notarize only; upload nothing, leave the server alone
# It prompts for secrets itself (login-keychain password, Apple ID app-specific password, the server's sudo password);
# nothing is stored in this file, in the log or in the repo. Steps: unlock the keychain, let codesign use the Developer
# ID key without a GUI prompt, store a notarytool profile once (or reuse ImageFlow's / LightFlow's: same Apple ID +
# team), restart Melon Cloud under pm2 and reload nginx on its server (so the release API the upload talks to is the
# current one), then run tooling/release-mac.sh, which builds through release.mjs, verifies the zip and DMG, uploads
# them to R2 through Melon Cloud and stages the release. Installed apps see it only after "Issue update" in
# https://melon.surf/admin ▸ Releases.
#   mac-notary-setup.sh [--dry-run] [--skip-build] [--no-server] [--suffix a] [--notes notes.md] [--apple-id …]
# The server is reached as $MELON_CLOUD_SSH (default ybouane@167.114.208.233, port $MELON_CLOUD_SSH_PORT or 2222,
# key $MELON_CLOUD_SSH_KEY or ~/Documents/Keys/sideprojectsb-ovh-rise-s.pem when present); the pm2 app is
# $MELON_CLOUD_PM2 or "Melon Cloud".
set -u
export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
PROFILE="${MELON_NOTARY_PROFILE:-melon-notary}"
TEAM="XVSWBMK947"
APPLE_ID="yassine@bouanane.com"
CLOUD_SSH="${MELON_CLOUD_SSH:-ybouane@167.114.208.233}"
CLOUD_PORT="${MELON_CLOUD_SSH_PORT:-2222}"
CLOUD_KEY="${MELON_CLOUD_SSH_KEY:-$HOME/Documents/Keys/sideprojectsb-ovh-rise-s.pem}"
CLOUD_PM2="${MELON_CLOUD_PM2:-Melon Cloud}"
DRY=(); PASS=(); SERVER=1
while [ $# -gt 0 ]; do case $1 in
	--dry-run) DRY=(--dry-run); SERVER=;;
	--stage) ;;   # the default now; kept so older instructions still work
	--no-server) SERVER=;;
	--skip-build) PASS+=("$1");;
	--apple-id) APPLE_ID=$2; shift;;
	--suffix|--notes) PASS+=("$1" "$2"); shift;;
	*) echo "unknown option $1"; exit 2;;
esac; shift; done
mkdir -p "$ROOT/dist/release"
LOG="$ROOT/dist/release/notary-setup-$(date +%Y%m%d-%H%M%S).log"

{
IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -1)
[ -n "$IDENTITY" ] || { echo "No Developer ID Application identity in the login keychain."; exit 1; }
echo "Identity: $IDENTITY"

echo "\n[1/5] Unlocking the login keychain (asks for your Mac login password)"
security unlock-keychain "$KEYCHAIN" || exit 1
security set-keychain-settings -t 7200 "$KEYCHAIN"   # stay unlocked for 2 h: the engine signing + notarization is long

echo "\n[2/5] Checking codesign can use the Developer ID key"
probe=$(mktemp -d)/probe; cp /bin/echo "$probe"
if ! codesign --force --options runtime --timestamp -s "$IDENTITY" "$probe" >/dev/null 2>&1; then
	echo "    the key is not usable without a prompt (errSecInternalComponent). Granting codesign access to it."
	echo "    Type your Mac login password once more (not stored; it goes straight to 'security')."
	printf "    Login password: "; read -rs KCPW; echo
	security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KCPW" "$KEYCHAIN" >/dev/null 2>&1
	unset KCPW
	codesign --force --options runtime --timestamp -s "$IDENTITY" "$probe" >/dev/null 2>&1 \
		|| { echo "    codesign still cannot use the key. Run this in Terminal ON the Mac (a GUI prompt may need 'Always Allow')."; exit 1; }
fi
echo "    ok"

echo "\n[3/5] Notarytool profile"
# Same Apple ID + team as ImageFlow and LightFlow, so their stored profile works here: reuse it before asking.
FOUND=
for P in "$PROFILE" imageflow-notary lightflow-notary; do
	if xcrun notarytool history --keychain-profile "$P" >/dev/null 2>&1; then FOUND=$P; break; fi
done
if [ -n "$FOUND" ]; then
	PROFILE=$FOUND; echo "    using existing profile '$PROFILE'."
else
	echo "    no stored profile. Paste an app-specific password from account.apple.com (Sign-In and Security) when asked; it is stored in your keychain as '$PROFILE', never in a file."
	xcrun notarytool store-credentials "$PROFILE" --apple-id "$APPLE_ID" --team-id "$TEAM" || exit 1
fi

echo "\n[4/5] Melon Cloud: pm2 restart + nginx reload"
if [ -n "$SERVER" ]; then
	SSHOPT=(-t -o ConnectTimeout=15 -p "$CLOUD_PORT"); [ -f "$CLOUD_KEY" ] && SSHOPT+=(-i "$CLOUD_KEY")
	echo "    on $CLOUD_SSH (sudo may ask for the server password, for nginx)"
	ssh "${SSHOPT[@]}" "$CLOUD_SSH" "pm2 restart '$CLOUD_PM2' --update-env && pm2 save >/dev/null \
		&& sudo nginx -t && (sudo systemctl reload nginx || sudo nginx -s reload)" \
		|| { echo "    the server step failed. Fix the ssh access (MELON_CLOUD_SSH / _PORT / _KEY) or rerun with --no-server."; exit 1; }
	for i in 1 2 3 4 5 6 7 8 9 10; do
		code=$(curl -s -o /dev/null -w '%{http_code}' https://melon.surf/) && [ "$code" -lt 500 ] && [ "$code" != 000 ] && break
		sleep 3
	done
	echo "    https://melon.surf answers $code"
else
	echo "    skipped"
fi

if [ ${#DRY[@]} -gt 0 ]; then STEP="Building, signing, notarizing + stapling (dry run: nothing uploaded)"
elif [[ " ${PASS[*]} " == *" --skip-build "* ]]; then STEP="Uploading + staging the existing build"
else STEP="Building, signing, notarizing + stapling, then uploading + staging"; fi
echo "\n[5/5] $STEP ($(date))"
MELON_NOTARY_PROFILE="$PROFILE" zsh "$ROOT/tooling/release-mac.sh" "${DRY[@]}" "${PASS[@]}"
VER=$(cd "$ROOT" && MELON_VERSION_SUFFIX="$(echo "${PASS[*]}" | sed -n 's/.*--suffix \([^ ]*\).*/\1/p')" tooling/melon-version.sh)
# release-mac.sh always exits 0 (its output goes through tee): read the verdict from its log.
grep -q "^release.mjs exit 0" "$ROOT/dist/release/release-$VER.log" \
	&& xcrun stapler validate "$ROOT/dist/release/$VER/Melon-$VER-darwin-arm64.dmg" >/dev/null 2>&1 \
	|| { echo "\nFAILED. Latest notary submissions:"; xcrun notarytool history --keychain-profile "$PROFILE" 2>&1 | head -12; echo "Read a rejection with: xcrun notarytool log <id> --keychain-profile $PROFILE"; exit 1; }
echo "\nGatekeeper check of the zip's app and the DMG: see the verify lines above (all should say 'accepted' / 'The validate action worked')."
[ ${#DRY[@]} -gt 0 ] || echo "Staged $VER. Publish it with \"Issue update\" in https://melon.surf/admin ▸ Releases."
} 2>&1 | tee "$LOG"
echo "\nDone. You can close this window. The log is $LOG."
