#!/bin/bash
# Offline verification for RmacDP.
#
# Runs only local, non-destructive checks: Swift typecheck, the display-guard
# state-transition tests, JavaScript syntax (files and inline HTML modules), the
# vendored noVNC-ARD tests, and every Tests/*.mjs except listed helpers. No
# network, no build, no app launch, no system changes.
#
# Usage: bash Tests/check-offline.sh

set -uo pipefail
shopt -s globstar nullglob

ROOT="$(cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

status=0

section() { printf '\n== %s ==\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; status=1; }

printf 'RmacDP offline verification\n'
printf 'swiftc: %s\n' "$(/usr/bin/swiftc --version 2>/dev/null | head -1)"
printf 'node:   %s\n' "$(node --version 2>/dev/null)"

# 1. Swift typecheck (parses and type-checks; does not build or link).
section 'Swift typecheck'
if /usr/bin/swiftc -typecheck Sources/DesktopViewer.swift Sources/main.swift; then
    echo 'OK: Sources/*.swift typecheck'
else
    fail 'Swift typecheck'
fi

section 'Experimental launcher and background agent'
/usr/bin/swiftc -typecheck -D RMACDP_EXPERIMENTAL Sources/DesktopViewer.swift Sources/main.swift || fail 'Experimental Swift typecheck'
/usr/bin/swiftc -typecheck Sources/LogoutAgent/main.swift || fail 'Background agent Swift typecheck'
for script in build-app.sh bundle-node.sh build-experimental.sh build-logout-agent.sh signing-identity.sh install-agent.sh; do
    /bin/bash -n "$script" || fail "$script syntax"
done

# 2. Display-guard state transitions. The script extracts the pure guard core
#    from Sources/main.swift, compiles it with Tests/display-guard-transitions.swift
#    and runs the result. No display APIs or app launches are involved.
section 'Display guard'
if ! bash Tests/display-guard-tests.sh; then
    fail 'display-guard-tests.sh'
fi

# 3. JavaScript syntax. Vendored .js files are ESM because
#    Vendor/noVNC-ARD/package.json sets "type": "module".
section 'JavaScript syntax'
js_files=(
    Sources/*.js
    Sources/*.mjs
    Vendor/noVNC-ARD/ard/**/*.js
    Vendor/noVNC-ARD/noVNC/**/*.js
    Vendor/noVNC-ARD/relay/*.mjs
)
js_bad=0
for file in "${js_files[@]}"; do
    if ! node --check "$file"; then
        printf 'syntax error: %s\n' "$file"
        js_bad=$((js_bad + 1))
    fi
done
if [ "$js_bad" -eq 0 ]; then
    echo "OK: ${#js_files[@]} JavaScript files parse"
else
    fail "$js_bad JavaScript file(s) failed syntax check"
fi

# ard.html carries its ARD bootstrap as an inline module, which a file-level
# node --check never sees. embedded-syntax.mjs extracts and parses each block.
if ! node Tests/embedded-syntax.mjs Vendor/noVNC-ARD/ard.html; then
    fail 'inline JavaScript in ard.html'
fi

# 4. Vendored noVNC-ARD tests (version, wire format, decoders, High Performance).
section 'Vendor tests'
vendor_tests=(Vendor/noVNC-ARD/ard/tests/test.*.js)
if [ "${#vendor_tests[@]}" -gt 0 ]; then
    if ! node --test "${vendor_tests[@]}"; then
        fail 'Vendor tests'
    fi
else
    fail 'no vendor tests found'
fi

# 5. RmacDP's own tests, when present. Every Tests/*.mjs is a test unless it is
#    listed here as a helper: embedded-syntax.mjs is invoked by section 3 and
#    takes file arguments, so node --test must never run it. Discovery does not
#    depend on the file name, so relay/reconnect tests are covered whatever
#    they are called.
section 'Tests/*.mjs'
test_helpers=(Tests/embedded-syntax.mjs)
tests=()
for file in Tests/*.mjs; do
    skip=0
    for helper in "${test_helpers[@]}"; do
        if [ "$file" = "$helper" ]; then
            skip=1
            break
        fi
    done
    [ "$skip" -eq 0 ] && tests+=("$file")
done
if [ "${#tests[@]}" -gt 0 ]; then
    if ! node --test "${tests[@]}"; then
        fail 'Tests/*.mjs'
    fi
else
    echo 'SKIP: no Tests/*.mjs yet'
fi

printf '\n'
if [ "$status" -eq 0 ]; then
    echo 'RESULT: all offline checks passed'
else
    echo 'RESULT: offline checks failed'
fi
exit "$status"
