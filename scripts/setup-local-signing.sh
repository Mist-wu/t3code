#!/usr/bin/env bash
# One-time setup: create a self-signed code signing certificate for local builds.
#
# macOS remembers permissions (microphone, accessibility, screen recording,
# keychain access) by an app's code signature. Unsigned builds are identified by
# a hash that changes with every build, so each deploy loses those permissions.
# Signing every build with this certificate keeps the identity stable.
#
# macOS asks for your login password once, to trust the certificate for code signing.
set -euo pipefail

name="${T3CODE_LOCAL_SIGNING_IDENTITY:-T3 Code Local Signing}"
keychain="$HOME/Library/Keychains/login.keychain-db"

if security find-identity -v -p codesigning | grep -qF "\"$name\""; then
  echo "\"$name\" is already set up."
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if ! security find-certificate -c "$name" "$keychain" >/dev/null 2>&1; then
  cat >"$work/cert.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$name
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$work/cert.cnf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
  password="$(openssl rand -hex 16)"
  # OpenSSL 3 defaults to a PKCS#12 cipher the macOS keychain can't read; -legacy is older OpenSSL's default.
  openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" -name "$name" \
    -out "$work/identity.p12" -passout "pass:$password" 2>/dev/null ||
    openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "$name" \
      -out "$work/identity.p12" -passout "pass:$password"
  security import "$work/identity.p12" -k "$keychain" -P "$password" -T /usr/bin/codesign
fi

echo "Trusting \"$name\" for code signing (macOS will ask for your password)..."
security find-certificate -c "$name" -p "$keychain" >"$work/cert.pem"
security add-trusted-cert -r trustRoot -p codeSign -k "$keychain" "$work/cert.pem"

security find-identity -v -p codesigning | grep -F "\"$name\""
echo "Done. scripts/deploy-local.sh now signs builds with \"$name\"."
