#!/bin/sh
# Install the macRDP background agent for a second account.
#
# Run as the account that uses macRDP:
#   sudo bash install-agent.sh SHORT_NAME "/path/to/RmacDP Logout Agent.app"
#
# When macOS runs this as administrator (osascript "do shell script ... with
# administrator privileges") there is no SUDO_USER. Name the account that
# authorized the prompt explicitly:
#   install-agent.sh SHORT_NAME APP_PATH --invoker INVOKER
#
# The agent keeps the installed names of earlier versions, so running this
# replaces an older agent. It also removes the sign-out helper those versions
# installed. The older /etc/sudoers.d/rmacdp rule is not touched.

set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH

old_helper_path=/usr/local/libexec/rmacdp-logout
old_sudoers_path=/etc/sudoers.d/rmacdp-logout

request_dir='/Library/Application Support/RmacDP'
ack_dir="$request_dir/acks"
backup_dir="$request_dir/backups"

# BEGIN agent-installer-core
# rmacdp_is_plain_short_name NAME
#
# Plain macOS short-name alphabet, so a name can never be read as an option,
# a path or shell syntax.
rmacdp_is_plain_short_name() {
    case "$1" in
        ''|[-]*|*[!A-Za-z0-9._-]*) return 1 ;;
    esac
    return 0
}

# rmacdp_is_plain_file_name NAME
#
# A bundle executable name may contain spaces, but never a path separator, a
# leading dash, or a newline.
rmacdp_is_plain_file_name() {
    case "$1" in
        ''|.|..|[-]*|*/*|*'
'*) return 1 ;;
    esac
    return 0
}

# rmacdp_arguments_valid ARGS...
rmacdp_arguments_valid() {
    case "$#" in
        2) return 0 ;;
        4) [ "$3" = '--invoker' ] ;;
        *) return 1 ;;
    esac
}

# rmacdp_invoker SUDO_USER INVOKER_ARG
#
# Pure. Prints the account the installer acts for. Ordinary sudo keeps
# SUDO_USER authoritative; --invoker is only consulted when sudo is absent
# (macOS's administrator prompt), and it may never contradict SUDO_USER.
rmacdp_invoker() {
    sudo_user=$1
    invoker_arg=$2
    if [ -n "$sudo_user" ]; then
        if [ -n "$invoker_arg" ] && [ "$invoker_arg" != "$sudo_user" ]; then
            return 1
        fi
        printf '%s\n' "$sudo_user"
    else
        [ -n "$invoker_arg" ] || return 1
        printf '%s\n' "$invoker_arg"
    fi
}

# rmacdp_agent_target_allowed TARGET INVOKER
#
# The agent is for a real, non-root account other than the one running the
# installer.
rmacdp_agent_target_allowed() {
    target=$1
    invoker=$2
    [ -n "$target" ] || return 1
    [ "$target" != 'root' ] || return 1
    [ "$target" != "$invoker" ] || return 1
    return 0
}

rmacdp_launch_agent_label=local.rmacdp.logout-agent
rmacdp_launch_agent_name=$rmacdp_launch_agent_label.plist
rmacdp_agent_dir=/usr/local/libexec/rmacdp-logout-agent
rmacdp_agent_bundle="$rmacdp_agent_dir/RmacDP Logout Agent.app"
rmacdp_agent_path="$rmacdp_agent_bundle/Contents/MacOS/RmacDP Logout Agent"

# rmacdp_launch_agent_path HOME
rmacdp_launch_agent_path() {
    printf '%s/Library/LaunchAgents/%s\n' "$1" "$rmacdp_launch_agent_name"
}

# rmacdp_is_legacy_agent_plist LABEL PROGRAM ARGUMENT
#
# True only for the exact obsolete job written before the dedicated agent
# existed: the same label, exactly two program arguments, and a viewer bundle
# asked to act as the logout agent. Any other plist is left alone.
rmacdp_is_legacy_agent_plist() {
    [ "$1" = "$rmacdp_launch_agent_label" ] || return 1
    [ "$3" = '--logout-agent' ] || return 1
    case "$2" in
        */Contents/MacOS/RmacDP|*/Contents/MacOS/RmacDP\ Experimental) return 0 ;;
    esac
    return 1
}

# rmacdp_launch_agent_plist AGENT_PATH
#
# Per-user LaunchAgent: Aqua sessions only, starts at sign-in, and does not
# keep restarting. The installer writes it but never bootstraps it into a
# running GUI.
rmacdp_launch_agent_plist() {
    agent_path=$1
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$rmacdp_launch_agent_label</string>
    <key>ProgramArguments</key>
    <array>
        <string>$agent_path</string>
        <string>--logout-agent</string>
    </array>
    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
    <key>ProcessType</key>
    <string>Interactive</string>
</dict>
</plist>
PLIST
}
# A loaded job can retain launch constraints for the previous executable,
# even when its process has exited. Never restart or unload another user's job.
rmacdp_job_absent() {
    if /bin/launchctl print "gui/$1/$rmacdp_launch_agent_label" >/dev/null 2>&1; then
        return 1
    else
        case $? in
            112|113) return 0 ;; # No GUI domain or no such service.
            125)
                # macOS returns 125 ("Domain does not support specified action")
                # for a signed-out user's gui/<uid> domain; corroborate with ps.
                if ! /bin/ps -u "$1" -o comm= 2>/dev/null | /usr/bin/grep -qE '(^|/)loginwindow$|RmacDP Logout Agent'; then
                    return 0
                fi
                return 1
                ;;
            *) return 2 ;;
        esac
    fi
}

rmacdp_require_idle() {
    if rmacdp_job_absent "$1"; then
        return 0
    else
        case $? in
            1) die "$(id -un "$1" 2>/dev/null || echo "UID $1") is still signed in, so its background agent can't be updated yet. Save your work and restart this Mac. Then run setup before you connect to that account. Don't sign it out instead, because that can freeze the screen." ;;
            *) die "Could not check the background agent for UID $1. Restart this Mac, then run setup before you connect to that account." ;;
        esac
    fi
}

rmacdp_check_replacement() {
    [ -e "$rmacdp_agent_bundle" ] || return 0
    rmacdp_require_idle "$target_uid"
    # All configured accounts share one executable.
    for marker in "$request_dir"/installed-*; do
        [ -f "$marker" ] && [ ! -L "$marker" ] || continue
        account_uid=${marker##*-}
        case "$account_uid" in ''|*[!0-9]*|"$target_uid") continue ;; esac
        rmacdp_require_idle "$account_uid"
    done
}

rmacdp_agent_current() {
    [ -f "$rmacdp_agent_path" ] && cmp -s "$app_executable" "$rmacdp_agent_path" &&
        /usr/bin/codesign --verify --deep --strict "$rmacdp_agent_bundle"
}

# rmacdp_write_record PATH VALUE
#
# Only root can write these files, so the agent and the app can trust them.
rmacdp_write_record() {
    [ ! -L "$1" ] || die "$1 is a symlink; remove it and run the installer again."
    [ ! -d "$1" ] || die "$1 is a directory; remove it and run the installer again."
    temporary_marker=$(mktemp "$request_dir/.record.XXXXXX")
    printf '%s\n' "$2" >"$temporary_marker"
    /usr/sbin/chown root:wheel "$temporary_marker"
    chmod 0644 "$temporary_marker"
    mv -f "$temporary_marker" "$1"
    temporary_marker=
    printf 'Installed %s\n' "$1"
}

# rmacdp_remove_old_file PATH
rmacdp_remove_old_file() {
    [ -f "$1" ] || [ -L "$1" ] || return 0
    rm -f "$1"
    printf 'Removed %s, which macRDP no longer uses\n' "$1"
}
# END agent-installer-core

usage() {
    printf '%s\n' 'usage: sudo bash install-agent.sh SHORT_NAME APP_PATH [--invoker SHORT_NAME]' >&2
    exit 64
}

die() {
    printf '%s\n' "$1" >&2
    exit 1
}

rmacdp_arguments_valid "$@" || usage

[ "$(id -u)" -eq 0 ] || die 'Run this with sudo, or from macOS: do shell script ... with administrator privileges'

target_name=$1
app_path=$2
invoker_arg=${4:-}

env_sudo_user=${SUDO_USER:-}
sudo_user=$(rmacdp_invoker "$env_sudo_user" "$invoker_arg") || {
    if [ -n "$env_sudo_user" ]; then
        die "--invoker $invoker_arg does not match SUDO_USER $env_sudo_user; refusing."
    fi
    die 'SUDO_USER is empty; run this through sudo or pass --invoker SHORT_NAME from the administrator prompt.'
}
rmacdp_is_plain_short_name "$sudo_user" || die "The invoking account is not a plain account name: $sudo_user"
[ "$sudo_user" != 'root' ] || die 'The invoking account must not be root.'
resolved_sudo_uid=$(id -u "$sudo_user" 2>/dev/null) || die "The invoking account does not name a local account: $sudo_user"
if [ -n "$env_sudo_user" ] && [ -n "${SUDO_UID:-}" ] && [ "$resolved_sudo_uid" != "$SUDO_UID" ]; then
    die "SUDO_USER ($sudo_user) does not match SUDO_UID ($SUDO_UID); refusing."
fi

rmacdp_is_plain_short_name "$target_name" || die "Target is not a plain account name: $target_name"
rmacdp_agent_target_allowed "$target_name" "$sudo_user" || die "Refusing to install the agent for $target_name; choose a non-root account other than $sudo_user."
case "$app_path" in
    /*) ;;
    *) die 'The agent app path must be absolute.' ;;
esac
case "$app_path" in
    *'
'*) die 'The agent app path must be one line.' ;;
esac
target_uid=$(id -u "$target_name" 2>/dev/null) || die "Unknown account: $target_name"
[ "$target_uid" -ne 0 ] || die 'Refusing to install the agent for root.'
target_home=$(/usr/bin/dscl . -read "/Users/$target_name" NFSHomeDirectory 2>/dev/null | awk 'NR == 1 { print $2 }')
[ -n "$target_home" ] || die "Cannot read the home directory for $target_name."
case "$target_home" in
    /?*) ;;
    *) die "Home directory for $target_name is not absolute: $target_home" ;;
esac
[ "$target_home" != '/' ] || die "Refusing to use / as the home directory for $target_name."
[ -d "$target_home" ] && [ ! -L "$target_home" ] || die "Home directory for $target_name is missing or unsafe: $target_home"
home_owner=$(stat -f '%u' "$target_home" 2>/dev/null) || die "Cannot read the owner of $target_home."
[ "$home_owner" = "$target_uid" ] || die "$target_home is not owned by $target_name."

[ -d "$app_path" ] && [ ! -L "$app_path" ] || die "Not a safe app bundle: $app_path"
app_info=$app_path/Contents/Info.plist
[ -f "$app_info" ] && [ ! -L "$app_info" ] || die "Missing Info.plist: $app_info"
bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app_info" 2>/dev/null) || die "Cannot read CFBundleIdentifier from $app_info."
[ "$bundle_id" = 'local.rmacdp.logout-agent' ] || die "Not RmacDP Logout Agent: $app_path has bundle id $bundle_id."
executable_name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app_info" 2>/dev/null) || die "Cannot read CFBundleExecutable from $app_info."
rmacdp_is_plain_file_name "$executable_name" || die "Unsafe CFBundleExecutable: $executable_name"
[ "$executable_name" = 'RmacDP Logout Agent' ] || die 'Unexpected agent executable.'
app_executable=$app_path/Contents/MacOS/$executable_name
[ -f "$app_executable" ] && [ ! -L "$app_executable" ] && [ -x "$app_executable" ] || die "Missing executable: $app_executable"
/usr/bin/codesign --verify --deep --strict "$app_path" >/dev/null 2>&1 || die "The agent app signature did not verify: $app_path"

# Refuse a busy upgrade before changing anything.
if ! rmacdp_agent_current; then rmacdp_check_replacement; fi

temporary_agent=
temporary_plist=
temporary_marker=
cleanup() {
    [ -z "$temporary_agent" ] || rm -rf "$temporary_agent"
    [ -z "$temporary_plist" ] || rm -f "$temporary_plist"
    [ -z "$temporary_marker" ] || rm -f "$temporary_marker"
}
trap cleanup EXIT

install -d -o root -g wheel -m 0755 /usr/local/libexec

if [ -e "$request_dir" ] || [ -L "$request_dir" ]; then
    [ -d "$request_dir" ] && [ ! -L "$request_dir" ] || die "$request_dir is not a safe directory."
    request_owner=$(stat -f '%u' "$request_dir" 2>/dev/null) || die "Cannot read the owner of $request_dir."
    [ "$request_owner" = 0 ] || die "$request_dir must be owned by root (found uid $request_owner)."
else
    install -d -o root -g wheel -m 0755 "$request_dir"
fi
if [ -e "$ack_dir" ] || [ -L "$ack_dir" ]; then
    [ -d "$ack_dir" ] && [ ! -L "$ack_dir" ] || die "$ack_dir is not a safe directory."
    ack_owner=$(stat -f '%u' "$ack_dir" 2>/dev/null) || die "Cannot read the owner of $ack_dir."
    [ "$ack_owner" = 0 ] || die "$ack_dir must be owned by root (found uid $ack_owner)."
else
    install -d -o root -g wheel -m 1777 "$ack_dir"
fi
chmod 0755 "$request_dir"
chmod 1777 "$ack_dir"

if [ -e "$rmacdp_agent_dir" ] || [ -L "$rmacdp_agent_dir" ]; then
    [ -d "$rmacdp_agent_dir" ] && [ ! -L "$rmacdp_agent_dir" ] || die "$rmacdp_agent_dir is not a safe directory."
    agent_dir_owner=$(stat -f '%u' "$rmacdp_agent_dir" 2>/dev/null) || die "Cannot read the owner of $rmacdp_agent_dir."
    [ "$agent_dir_owner" = 0 ] || die "$rmacdp_agent_dir must be owned by root (found uid $agent_dir_owner)."
else
    install -d -o root -g wheel -m 0755 "$rmacdp_agent_dir"
fi
[ ! -L "$rmacdp_agent_path" ] || die "$rmacdp_agent_path is a symlink; remove it and run the installer again."
if [ -e "$rmacdp_agent_path" ]; then
    [ -f "$rmacdp_agent_path" ] || die "$rmacdp_agent_path is not a regular file."
    agent_owner=$(stat -f '%u' "$rmacdp_agent_path" 2>/dev/null) || die "Cannot read the owner of $rmacdp_agent_path."
    [ "$agent_owner" = 0 ] || die "$rmacdp_agent_path must be owned by root (found uid $agent_owner)."
fi
[ ! -L "$rmacdp_agent_bundle" ] || die "Refusing symlinked agent bundle."
if rmacdp_agent_current; then
    printf 'Kept %s (already current)\n' "$rmacdp_agent_path"
else
    temporary_agent=$(mktemp -d "$rmacdp_agent_dir/.rmacdp-logout-agent.XXXXXX")
    staged="$temporary_agent/RmacDP Logout Agent.app"
    /usr/bin/ditto --noacl "$app_path" "$staged"
    /usr/sbin/chown -Rh root:wheel "$staged"
    chmod -R go-w "$staged"
    /usr/bin/codesign --verify --deep --strict "$staged"
    rmacdp_check_replacement
    if [ -e "$rmacdp_agent_bundle" ]; then
        mv "$rmacdp_agent_bundle" "$temporary_agent/previous.app"
    fi
    if ! mv "$staged" "$rmacdp_agent_bundle"; then
        [ ! -d "$temporary_agent/previous.app" ] || mv "$temporary_agent/previous.app" "$rmacdp_agent_bundle"
        die "Cannot install the agent bundle."
    fi
    rm -rf "$temporary_agent"
    temporary_agent=
    printf 'Installed %s\n' "$rmacdp_agent_path"
fi

library_dir=$target_home/Library
launch_agents_dir=$library_dir/LaunchAgents
plist_path=$(rmacdp_launch_agent_path "$target_home")
[ -x /usr/bin/sudo ] || die '/usr/bin/sudo is missing; cannot write the LaunchAgent as the target account.'
/usr/bin/sudo -u "$target_name" /bin/mkdir -p "$launch_agents_dir" || die "Cannot create $launch_agents_dir as $target_name."
[ -d "$library_dir" ] && [ ! -L "$library_dir" ] || die "$library_dir is not a safe directory."
library_owner=$(stat -f '%u' "$library_dir" 2>/dev/null) || die "Cannot read the owner of $library_dir."
[ "$library_owner" = "$target_uid" ] || die "$library_dir is not owned by $target_name."
[ -d "$launch_agents_dir" ] && [ ! -L "$launch_agents_dir" ] || die "$launch_agents_dir is not a safe directory."
launch_agents_owner=$(stat -f '%u' "$launch_agents_dir" 2>/dev/null) || die "Cannot read the owner of $launch_agents_dir."
[ "$launch_agents_owner" = "$target_uid" ] || die "$launch_agents_dir is not owned by $target_name."
[ ! -L "$plist_path" ] || die "$plist_path is a symlink; remove it and run the installer again."
if [ -e "$plist_path" ]; then
    [ -f "$plist_path" ] || die "$plist_path is not a regular file."
    plist_owner=$(stat -f '%u' "$plist_path" 2>/dev/null) || die "Cannot read the owner of $plist_path."
    [ "$plist_owner" = "$target_uid" ] || die "$plist_path is not owned by $target_name."

    legacy_label=$(/usr/libexec/PlistBuddy -c 'Print :Label' "$plist_path" 2>/dev/null || true)
    legacy_program=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$plist_path" 2>/dev/null || true)
    legacy_argument=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist_path" 2>/dev/null || true)
    legacy_extra=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$plist_path" 2>/dev/null || true)
    if [ -z "$legacy_extra" ] &&
        rmacdp_is_legacy_agent_plist "$legacy_label" "$legacy_program" "$legacy_argument"; then
        if [ -e "$backup_dir" ] || [ -L "$backup_dir" ]; then
            [ -d "$backup_dir" ] && [ ! -L "$backup_dir" ] || die "$backup_dir is not a safe directory."
            backup_owner=$(stat -f '%u' "$backup_dir" 2>/dev/null) || die "Cannot read the owner of $backup_dir."
            [ "$backup_owner" = 0 ] || die "$backup_dir must be owned by root (found uid $backup_owner)."
        else
            install -d -o root -g wheel -m 0700 "$backup_dir"
        fi
        legacy_backup=$(mktemp "$backup_dir/$rmacdp_launch_agent_name.XXXXXXXX")
        cp -p "$plist_path" "$legacy_backup"
        /usr/sbin/chown root:wheel "$legacy_backup"
        chmod 0400 "$legacy_backup"
        printf 'Preserved the legacy LaunchAgent at %s\n' "$legacy_backup"
    fi
fi
temporary_plist=$(mktemp "$request_dir/.rmacdp-launch-agent.XXXXXX")
rmacdp_launch_agent_plist "$rmacdp_agent_path" >"$temporary_plist"
chmod 0644 "$temporary_plist"
plutil -lint "$temporary_plist" >/dev/null || die 'The generated LaunchAgent plist did not validate; nothing was installed.'
if [ -f "$plist_path" ] && cmp -s "$temporary_plist" "$plist_path"; then
    printf 'Kept %s (already current)\n' "$plist_path"
else
    /usr/bin/sudo -u "$target_name" /usr/bin/install -m 0644 "$temporary_plist" "$plist_path"
    printf 'Installed %s for %s\n' "$plist_path" "$target_name"
fi

# Older Shared builds used a second job label. Move only this exact
# obsolete job out of LaunchAgents, as its owner, after the new job exists.
old_label=local.rmacdp.experimental.logout-agent
old_job="$launch_agents_dir/$old_label.plist"
old_viewer='/Users/Shared/RmacDP/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental'
if [ -f "$old_job" ] && [ ! -L "$old_job" ] &&
   [ "$(stat -f '%u' "$old_job")" = "$target_uid" ]; then
    old_field() { /usr/bin/sudo -u "$target_name" /usr/libexec/PlistBuddy -c "Print :$1" "$old_job" 2>/dev/null; }
    if [ "$(old_field Label)" = "$old_label" ] &&
       [ "$(old_field ProgramArguments:0)" = "$old_viewer" ] &&
       [ "$(old_field ProgramArguments:1)" = '--logout-agent' ] &&
       ! old_field ProgramArguments:2 >/dev/null &&
       ! old_field Program >/dev/null; then
        saved=$(/usr/bin/sudo -u "$target_name" /usr/bin/mktemp -d "$library_dir/RmacDP-Backup.XXXXXXXX")
        /usr/bin/sudo -u "$target_name" /bin/mv "$old_job" "$saved/$old_label.plist"
        printf 'Moved the obsolete duplicate login item to %s\n' "$saved"
    fi
fi

rmacdp_write_record "$request_dir/controller-$target_uid" "$resolved_sudo_uid"
rmacdp_write_record "$request_dir/installed-$target_uid" "$target_uid"

# Earlier versions signed the account out through this helper.
rmacdp_remove_old_file "$old_sudoers_path"
rmacdp_remove_old_file "$old_helper_path"
rmacdp_remove_old_file "$request_dir/logout-request-$target_uid"

printf '%s\n' "The agent starts at $target_name's next sign-in. It was not started in the current session."
