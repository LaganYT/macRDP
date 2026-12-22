#!/bin/bash
# Build the background agent. "RmacDP Logout Agent.app" is its original name,
# kept so that setup replaces an installed agent instead of adding another.
#
# The viewer packages an existing copy of this app under
# RmacDP.app/Contents/Helpers and never rebuilds it, so the
# independent agent keeps its own signing identity across viewer rebuilds.
#
# Signing uses RMACDP_SIGN_IDENTITY, then the saved per-user identity (see
# signing-identity.sh), then ad-hoc "-".

set -euo pipefail
cd -- "$(dirname -- "$0")"

# shellcheck source=signing-identity.sh
source ./signing-identity.sh

swiftc=${RMACDP_SWIFTC:-/usr/bin/swiftc}
codesign=${RMACDP_CODESIGN:-/usr/bin/codesign}

app="RmacDP Logout Agent.app"
stage=$(mktemp -d .logout-build.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
out="$stage/$app/Contents"
mkdir -p "$out/MacOS"
cat > "$out/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.rmacdp.logout-agent</string>
<key>CFBundleName</key><string>RmacDP Logout Agent</string>
<key>CFBundleExecutable</key><string>RmacDP Logout Agent</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST

sign_identity=$(rmacdp_resolve_signing_identity)
if [ "$sign_identity" = '-' ]; then
    sign_label='ad-hoc'
else
    sign_label=$sign_identity
fi
printf 'signing %s with: %s\n' "$app" "$sign_label"

"$swiftc" -target arm64-apple-macos13.0 -O Sources/LogoutAgent/main.swift -o "$out/MacOS/RmacDP Logout Agent"
"$codesign" --force --sign "$sign_identity" "$stage/$app"
"$codesign" --verify --deep --strict "$stage/$app"
if [[ -e "$app" ]]; then mv "$app" "$stage/previous.app"; fi
mv "$stage/$app" "$app"
printf 'built %s\n' "$PWD/$app"
