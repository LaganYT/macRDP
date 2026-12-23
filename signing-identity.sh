#!/bin/bash
# Shared code-signing identity resolution for macRDP builds.
#
# Source this file from a build script:
#   source ./signing-identity.sh
#   sign_identity=$(rmacdp_resolve_signing_identity)
#
# Or manage the saved per-user identity from a terminal:
#   bash signing-identity.sh show
#   bash signing-identity.sh save "Developer ID Application: Name (TEAM)"
#   bash signing-identity.sh clear
#
# Resolution order:
#   1. RMACDP_SIGN_IDENTITY, when set for this build.
#   2. The saved per-user identity, when the user opted in with `save`.
#   3. Ad-hoc signing ("-").
#
# A configured identity is always validated against the keychain. macRDP never
# picks an identity by itself, so an unrelated certificate is never selected.

# rmacdp_signing_config_path
#
# Prints the per-user identity file. RMACDP_SIGNING_CONFIG overrides it, which
# tests use to stay inside a scratch directory.
rmacdp_signing_config_path() {
    if [ -n "${RMACDP_SIGNING_CONFIG:-}" ]; then
        printf '%s\n' "$RMACDP_SIGNING_CONFIG"
        return 0
    fi
    printf '%s/rmacdp/signing-identity\n' "${XDG_CONFIG_HOME:-$HOME/.config}"
}

# rmacdp_signing_identity_exists NAME
#
# True only when NAME exactly matches a valid code-signing identity that
# `security` reports. The list is never used to choose an identity.
rmacdp_signing_identity_exists() {
    local name=${1:-} identity_list line candidate
    [ -n "$name" ] || return 1
    identity_list=$(security find-identity -v -p codesigning 2>/dev/null) || return 1
    while IFS= read -r line; do
        case "$line" in
            *') '*'"'*'"') ;;
            *) continue ;;
        esac
        # Line shape: `  1) HASH "Identity Name"`.
        candidate=${line#*\"}
        candidate=${candidate%\"}
        if [ "$candidate" = "$name" ]; then
            return 0
        fi
    done <<<"$identity_list"
    return 1
}

# rmacdp_trim VALUE
rmacdp_trim() {
    local value=${1:-}
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    printf '%s\n' "$value"
}

# rmacdp_resolve_signing_identity
#
# Prints the identity a build should sign with: an explicit
# RMACDP_SIGN_IDENTITY, the saved per-user identity, or "-" for ad-hoc.
# An identity that was configured but is not valid is an error, never a silent
# fallback to ad-hoc or to some other certificate.
rmacdp_resolve_signing_identity() {
    local config saved
    if [ -n "${RMACDP_SIGN_IDENTITY:-}" ]; then
        if ! rmacdp_signing_identity_exists "$RMACDP_SIGN_IDENTITY"; then
            printf 'error: RMACDP_SIGN_IDENTITY is not a valid code-signing identity: %s\n' \
                "$RMACDP_SIGN_IDENTITY" >&2
            printf 'hint: list identities with: security find-identity -v -p codesigning\n' >&2
            return 1
        fi
        printf '%s\n' "$RMACDP_SIGN_IDENTITY"
        return 0
    fi

    config=$(rmacdp_signing_config_path)
    if [ -e "$config" ]; then
        if [ ! -f "$config" ]; then
            printf 'error: saved signing identity is not a regular file: %s\n' "$config" >&2
            return 1
        fi
        saved=
        IFS= read -r saved <"$config" || true
        saved=$(rmacdp_trim "$saved")
        if [ -z "$saved" ]; then
            printf 'error: saved signing identity is empty: %s\n' "$config" >&2
            return 1
        fi
        if ! rmacdp_signing_identity_exists "$saved"; then
            printf 'error: saved signing identity is no longer valid: %s\n' "$saved" >&2
            printf 'hint: save a valid identity or clear %s\n' "$config" >&2
            return 1
        fi
        printf '%s\n' "$saved"
        return 0
    fi

    printf '%s\n' '-'
}

# rmacdp_save_signing_identity NAME
#
# Opts this user into NAME for future builds. Validates first, then writes the
# file 0600 under a 0700 directory.
rmacdp_save_signing_identity() {
    local name=${1:-} config directory temporary
    if [ -z "$name" ]; then
        printf 'usage: bash signing-identity.sh save "Identity Name"\n' >&2
        return 64
    fi
    if ! rmacdp_signing_identity_exists "$name"; then
        printf 'error: not a valid code-signing identity: %s\n' "$name" >&2
        printf 'hint: list identities with: security find-identity -v -p codesigning\n' >&2
        return 1
    fi
    config=$(rmacdp_signing_config_path)
    directory=$(dirname "$config")
    ( umask 077 && mkdir -p "$directory" ) || return 1
    temporary=$(mktemp "$directory/.signing-identity.XXXXXX") || return 1
    printf '%s\n' "$name" >"$temporary" || { rm -f "$temporary"; return 1; }
    chmod 0600 "$temporary" || { rm -f "$temporary"; return 1; }
    mv -f "$temporary" "$config" || { rm -f "$temporary"; return 1; }
    printf 'saved signing identity for future builds: %s\n' "$name" >&2
}

# rmacdp_clear_signing_identity
rmacdp_clear_signing_identity() {
    local config=$(rmacdp_signing_config_path)
    rm -f "$config"
}

# Command line use. When sourced, BASH_SOURCE[0] is this file but $0 is the
# caller, so the build scripts never run the dispatcher.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    case "${1:-show}" in
        show)
            rmacdp_resolve_signing_identity
            ;;
        save)
            shift
            rmacdp_save_signing_identity "${1:-}"
            ;;
        clear)
            rmacdp_clear_signing_identity
            ;;
        *)
            printf 'usage: bash signing-identity.sh [show|save IDENTITY|clear]\n' >&2
            exit 64
            ;;
    esac
fi
