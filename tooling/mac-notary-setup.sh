#!/bin/zsh
# One-shot macOS signing + notarization for Melon, run by the owner in Terminal on the Mac:
#   zsh tooling/mac-notary-setup.sh               # build, sign, notarize, staple, verify, upload + stage, GitHub draft
#   zsh tooling/mac-notary-setup.sh --skip-build  # upload + stage what dist/release/<version>/ already holds
#   zsh tooling/mac-notary-setup.sh --dry-run     # build + notarize only; upload nothing
# It prompts for secrets itself (login-keychain password, Apple ID app-specific password); nothing is stored in this
# file, in the log or in the repo. Steps: unlock the keychain, let codesign use the Developer ID key without a GUI
# prompt, store a notarytool profile once (or reuse ImageFlow's / LightFlow's: same Apple ID + team), then run
# tooling/release-mac.sh, which builds through release.mjs, verifies the zip and DMG, uploads them to the R2 bucket
# behind updates.melon.surf through Melon Cloud and stages the release (a record in Melon Cloud's database: the server
# needs no restart). Last, the DMG, the update zip and the melon-core runtimes go into a DRAFT GitHub release
# v<version> (gh). Installed apps and the website see the release only after "Issue update" in
# https://melon.surf/admin ▸ Releases; publish the GitHub draft at the same time.
#   mac-notary-setup.sh [--dry-run] [--skip-build] [--no-github] [--suffix a] [--notes notes.md] [--apple-id …]
set -u
export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
PROFILE="${MELON_NOTARY_PROFILE:-melon-notary}"
TEAM="XVSWBMK947"
APPLE_ID="yassine@bouanane.com"
DRY=(); PASS=(); GITHUB=1; NOTES=
while [ $# -gt 0 ]; do case $1 in
	--dry-run) DRY=(--dry-run); GITHUB=;;
	--stage) ;;   # the default now; kept so older instructions still work
	--no-github) GITHUB=;;
	--notes) NOTES=$2; PASS+=("$1" "$2"); shift;;
	--skip-build) PASS+=("$1");;
	--apple-id) APPLE_ID=$2; shift;;
	--suffix) PASS+=("$1" "$2"); shift;;
	*) echo "unknown option $1"; exit 2;;
esac; shift; done
mkdir -p "$ROOT/dist/release"
LOG="$ROOT/dist/release/notary-setup-$(date +%Y%m%d-%H%M%S).log"

{
IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -1)
[ -n "$IDENTITY" ] || { echo "No Developer ID Application identity in the login keychain."; exit 1; }
echo "Identity: $IDENTITY"

echo "\n[1/4] Unlocking the login keychain (asks for your Mac login password)"
security unlock-keychain "$KEYCHAIN" || exit 1
security set-keychain-settings -t 7200 "$KEYCHAIN"   # stay unlocked for 2 h: the engine signing + notarization is long

echo "\n[2/4] Checking codesign can use the Developer ID key"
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

echo "\n[3/4] Notarytool profile"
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

if [ ${#DRY[@]} -gt 0 ]; then STEP="Building, signing, notarizing + stapling (dry run: nothing uploaded)"
elif [[ " ${PASS[*]} " == *" --skip-build "* ]]; then STEP="Uploading + staging the existing build"
else STEP="Building, signing, notarizing + stapling, then uploading + staging"; fi
echo "\n[4/4] $STEP ($(date))"
MELON_NOTARY_PROFILE="$PROFILE" zsh "$ROOT/tooling/release-mac.sh" "${DRY[@]}" "${PASS[@]}"
VER=$(cd "$ROOT" && MELON_VERSION_SUFFIX="$(echo "${PASS[*]}" | sed -n 's/.*--suffix \([^ ]*\).*/\1/p')" tooling/melon-version.sh)
# release-mac.sh always exits 0 (its output goes through tee): read the verdict from its log.
grep -q "^release.mjs exit 0" "$ROOT/dist/release/release-$VER.log" \
	&& xcrun stapler validate "$ROOT/dist/release/$VER/Melon-$VER-darwin-arm64.dmg" >/dev/null 2>&1 \
	|| { echo "\nFAILED. Latest notary submissions:"; xcrun notarytool history --keychain-profile "$PROFILE" 2>&1 | head -12; echo "Read a rejection with: xcrun notarytool log <id> --keychain-profile $PROFILE"; exit 1; }
echo "\nGatekeeper check of the zip's app and the DMG: see the verify lines above (all should say 'accepted' / 'The validate action worked')."
[ ${#DRY[@]} -gt 0 ] || echo "Staged $VER. Publish it with \"Issue update\" in https://melon.surf/admin ▸ Releases."

if [ -n "$GITHUB" ]; then
	echo "\nGitHub: draft release v$VER"
	OUT="$ROOT/dist/release/$VER"
	ASSETS=("$OUT/Melon-$VER-darwin-arm64.dmg" "$OUT/Melon-$VER-darwin-arm64.zip" "$OUT"/melon-core-$VER-*.tar.gz)
	cd "$ROOT"
	if gh release view "v$VER" >/dev/null 2>&1; then
		gh release upload "v$VER" "${ASSETS[@]}" --clobber || { echo "    the GitHub upload failed (the R2 release is staged regardless)."; exit 1; }
	else
		NOTEARGS=(--generate-notes); [ -n "$NOTES" ] && NOTEARGS=(--notes-file "$NOTES")
		gh release create "v$VER" "${ASSETS[@]}" --draft --title "Melon $VER" --target "$(git rev-parse HEAD)" "${NOTEARGS[@]}" \
			|| { echo "    the GitHub release failed (the R2 release is staged regardless). Is gh signed in (gh auth status)?"; exit 1; }
	fi
	echo "    $(gh release view "v$VER" --json url -q .url)"
fi
} 2>&1 | tee "$LOG"
echo "\nDone. You can close this window. The log is $LOG."
