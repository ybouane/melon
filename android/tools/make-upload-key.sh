#!/bin/bash
# Creates the Play upload key once. keytool asks for the password itself; this script stores nothing secret.
#   android/tools/make-upload-key.sh /a/folder/outside/the/repo/melon-upload.jks
# Then write android/keystore.properties (git ignores it): storeFile, storePassword, keyAlias=upload, keyPassword.
set -euo pipefail
OUT="${1:?path for the new key file, outside the repository}"
[ -e "$OUT" ] && { echo "$OUT exists; not overwriting it" >&2; exit 1; }
"${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}/bin/keytool" -genkeypair -v -keystore "$OUT" -storetype PKCS12 \
  -alias upload -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Melon"
