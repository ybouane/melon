#!/usr/bin/env bash
# One-time: create a stable self-signed "Melon Dev" code-signing identity in the login keychain.
#
# Why: ad-hoc signing (`codesign -s -`) produces a NEW signature every build, so macOS/TCC treats
# each rebuild as a different app and re-asks for permissions (disk access, etc.). Signing with a
# STABLE identity gives the app a constant "designated requirement", so granted permissions persist
# across the agent's rebuilds — you accept once. build-app.sh auto-uses this identity if present.
#
# Self-signed (not Developer ID): fine for local dev; for distribution you'd use a real Dev-ID cert.
set -euo pipefail
NAME="Melon Dev"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
OSSL="$(command -v /opt/homebrew/bin/openssl || command -v openssl)"

# Self-signed code-signing certs don't show in `find-identity -v`; find-certificate -c does.
if security find-certificate -c "$NAME" >/dev/null 2>&1; then
  echo "✓ '$NAME' code-signing identity already exists."
  exit 0
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/cfg" <<'CFG'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = Melon Dev
[v3]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CFG

"$OSSL" req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -config "$TMP/cfg" -extensions v3 >/dev/null 2>&1
# OpenSSL 3 defaults to a PKCS#12 MAC macOS can't read — use the legacy provider + SHA-1 PBE + a
# non-empty password so `security import` accepts it.
"$OSSL" pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -out "$TMP/id.p12" \
  -passout pass:melon -legacy -macalg sha1 -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES >/dev/null 2>&1

# Import key+cert; -A + -T codesign authorize codesign to use the key without a GUI prompt.
security import "$TMP/id.p12" -k "$KEYCHAIN" -P melon -A -T /usr/bin/codesign >/dev/null

# Self-signed certs don't appear in `find-identity -v` (no trust), but codesign can still use them —
# so verify by actually signing a throwaway binary.
T="$(mktemp -d)"; printf 'int main(){return 0;}' > "$T/a.c"; cc -o "$T/a" "$T/a.c" 2>/dev/null || true
if codesign --force --sign "$NAME" "$T/a" >/dev/null 2>&1; then
  rm -rf "$T"
  echo "✓ Created '$NAME' code-signing identity. Rebuilds will be signed stably; grant permissions once."
else
  rm -rf "$T"
  echo "✗ Could not create '$NAME' identity. You can create one manually in Keychain Access →"
  echo "  Certificate Assistant → Create a Certificate → Name 'Melon Dev', Type: Code Signing, self-signed."
  exit 1
fi
