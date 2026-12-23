#!/bin/bash
# Verify the exact bundle about to be deployed, without running it or the installer.
set -euo pipefail
cd "$(dirname "$0")/.."
app=${1:-"$PWD/dist/macRDP.app"}
contents="$app/Contents"
agent="$contents/Helpers/RmacDP Logout Agent.app"
setup="$contents/Resources/AgentSetup"
executable="$contents/MacOS/macRDP"
for bundle in "$app" "$agent"; do
    /usr/bin/codesign --verify --deep --strict "$bundle"
done
test "$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")" = local.rmacdp.experimental
test "$(plutil -extract CFBundleIdentifier raw "$agent/Contents/Info.plist")" = local.rmacdp.logout-agent
test -x "$agent/Contents/MacOS/RmacDP Logout Agent"
test -x "$executable"
test -x "$contents/MacOS/node"
test -s "$contents/Resources/Node-LICENSE"
test "$(plutil -extract CFBundleName raw "$contents/Info.plist")" = macRDP
cmp install-agent.sh "$setup/install-agent.sh"
cmp Sources/viewer-relay.mjs "$contents/Resources/viewer-relay.mjs"
cmp Sources/session-keeper.mjs "$contents/Resources/session-keeper.mjs"
cmp Sources/remote-clicker.js "$contents/Resources/noVNC-ARD/remote-clicker.js"
diff -qr -x remote-clicker.js -x tests Vendor/noVNC-ARD "$contents/Resources/noVNC-ARD"
for src in Sources/main.swift Sources/DesktopViewer.swift; do
    if [[ "$src" -nt "$executable" ]]; then
        echo "Viewer predates $src. Rebuild before deploying." >&2
        exit 1
    fi
done
if [[ Sources/LogoutAgent/main.swift -nt "$agent/Contents/MacOS/RmacDP Logout Agent" ]]; then
    echo 'The packaged agent predates its source. Rebuild the agent before the viewer.' >&2
    exit 1
fi
echo 'Verified signatures, agent setup, app identities, resources and source timestamps.'
