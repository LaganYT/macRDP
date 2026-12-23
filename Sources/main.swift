import AppKit
import Network
import SystemConfiguration
#if RMACDP_EXPERIMENTAL
import CryptoKit
import IOKit
import LocalAuthentication
import Security
#endif

// BEGIN display-guard-core
/// What CoreGraphics reports about this Mac's built-in panel on one reading.
///
/// `absent` and `enumerationFailed` are deliberately distinct: `absent` is a
/// successful enumeration that found no built-in panel (a closed lid or a
/// desktop Mac), while `enumerationFailed` means the display list could not be
/// read, so nothing can be concluded about the panel. Only `absent` after an
/// active reading is evidence that the panel went away.
enum BuiltInDisplayState: Equatable {
    case active
    case inactive
    case absent
    case enumerationFailed
}

enum BuiltInDisplayAction: Equatable {
    case none
    case disconnect
}

/// Debounces built-in display readings so a transient reconfiguration does not
/// masquerade as a deactivation.
///
/// The guard only arms after it has observed the panel active; a session that
/// starts in clamshell mode (or on a Mac without a built-in panel) therefore
/// never disconnects because of a panel it never saw.
struct BuiltInDisplayGuard: Equatable {
    let requiredConsecutiveNotActive: Int
    private(set) var hasSeenActive = false
    private(set) var consecutiveNotActive = 0

    init(requiredConsecutiveNotActive: Int = 2) {
        self.requiredConsecutiveNotActive = max(1, requiredConsecutiveNotActive)
    }

    /// Whether a monitor is worth starting for the session's first reading.
    /// No built-in panel online means there is nothing to protect; an
    /// enumeration failure is not proof of absence, so keep watching.
    static func shouldMonitor(initial: BuiltInDisplayState, isOffConsole: Bool) -> Bool {
        !isOffConsole && initial != .absent
    }

    /// Consumes one reading. Off-console ticks are ignored and clear the
    /// debounce, so leaving the console cannot accumulate a disconnect.
    mutating func observe(_ state: BuiltInDisplayState, isOffConsole: Bool) -> BuiltInDisplayAction {
        if isOffConsole {
            consecutiveNotActive = 0
            return .none
        }
        switch state {
        case .active:
            hasSeenActive = true
            consecutiveNotActive = 0
        case .inactive, .absent:
            guard hasSeenActive else {
                consecutiveNotActive = 0
                return .none
            }
            consecutiveNotActive += 1
            guard consecutiveNotActive >= requiredConsecutiveNotActive else { return .none }
            hasSeenActive = false
            consecutiveNotActive = 0
            return .disconnect
        case .enumerationFailed:
            // Unknown is not evidence of deactivation: hold the current
            // streak rather than resetting it or tripping on a transient
            // failure. A genuine disappearance still completes the streak.
            break
        }
        return .none
    }
}
// END display-guard-core

#if RMACDP_EXPERIMENTAL
// BEGIN fixed-resolution-guard
/// What can be proven about the GUI session on the physical display, and
/// whether the account a fixed-size request targets is signed out. Every
/// "unknown" refuses: a fixed size can re-mode the panel the user is looking
/// at, so only positive evidence may authorize it.
enum ConsoleSessionState: Equatable {
    case onConsole
    case offConsole
    case unknown
}

enum ConsoleOwnerState: Equatable {
    case currentUser
    case anotherUser
    case unknown
}

enum AccountSessionState: Equatable {
    case loggedOut
    case loggedIn
    case unknown
}

enum FixedResolutionDecision: Equatable {
    /// The account is signed out: a virtual display of the chosen size is safe.
    case proceed
    /// The account is signed in. Asking for a size then turns the built-in
    /// display off until the virtual one goes away, so attach without one.
    case attach
    case refuse(String)
}

/// One entry of SCDynamicStore's State:/Users/ConsoleUser SessionInfo list.
/// Fields the dynamic store omits stay nil and refuse downstream.
struct ConsoleSessionEntry: Equatable {
    let userName: String?
    let userID: uid_t?
    let onConsole: Bool?
}

/// What the console session list proved.
enum ConsoleSessionListState: Equatable {
    case currentUserOnConsole
    case currentUserNotOnConsole
    case targetPresent
    case invalid
}

/// What `launchctl print gui/<uid>` proved about the account's GUI domain.
enum LaunchctlDomainState: Equatable {
    case exists
    case absent
    /// exit 125 "Domain does not support specified action": macOS answers
    /// this after the account logs out, so it proves nothing either way.
    case inconclusive
    /// Permission denied: never readable as logout evidence.
    case denied
    case unknown
}

/// What the loginwindow processes in `ps -axo uid=,comm=` proved.
enum LoginwindowTableState: Equatable {
    case currentUserOnly
    case targetPresent
    case currentUserMissing
    case invalid
}

/// What loginwindow's own unified-log records proved about the target.
enum LoginwindowLogState: Equatable {
    /// The newest target session logged `LogoutComplete` and nothing newer
    /// logged in.
    case loggedOut
    /// A target session has no `LogoutComplete` after it.
    case loggedIn
    /// No target session appears in the bounded log window.
    case absent
    /// The log was unreadable or contradicted itself.
    case invalid
}

struct FixedResolutionGuard: Equatable {
    /// A missing on-console flag is unknown, never "not on console". The
    /// caller folds in the login-done flag before calling this.
    static func consoleSession(onConsole: Bool?) -> ConsoleSessionState {
        guard let onConsole else { return .unknown }
        return onConsole ? .onConsole : .offConsole
    }

    /// Compares the window server's console user with the account running
    /// macRDP. A missing or empty name is unknown, not a mismatch.
    static func consoleOwner(consoleUserName: String?,
                             currentUserName: String) -> ConsoleOwnerState {
        guard let consoleUserName, !consoleUserName.isEmpty else { return .unknown }
        return consoleUserName.caseInsensitiveCompare(currentUserName) == .orderedSame
            ? .currentUser : .anotherUser
    }

    /// True when `who` lists a session for the account.
    static func whoLists(_ output: String, user: String) -> Bool {
        output.split(separator: "\n").contains { line in
            guard let name = line.split(whereSeparator: { $0 == " " || $0 == "\t" }).first else {
                return false
            }
            return String(name).caseInsensitiveCompare(user) == .orderedSame
        }
    }

    /// True when `who` lists the account on a non-console line (e.g. `ttys002`).
    /// Screen Sharing can leave a stale `user console` utmpx entry after a clean
    /// logout, whereas a real `ttys*` entry still indicates an active shell.
    static func whoListsNonConsole(_ output: String, user: String) -> Bool {
        output.split(separator: "\n").contains { line in
            let cols = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard cols.count >= 2 else { return false }
            let matchesUser = String(cols[0]).caseInsensitiveCompare(user) == .orderedSame
            return matchesUser && cols[1] != "console"
        }
    }

    /// Classifies `launchctl print gui/<uid>`: what does it prove?
    ///
    /// - exit 0: the domain exists, so the account has a session
    /// - "Could not find domain": no domain, which is evidence of logout
    /// - permission denied: the domain may belong to someone else; refuse
    /// - exit 125 / "Domain does not support specified action": macOS answers
    ///   this after logout, so it is inconclusive, never "signed in"
    ///
    /// Anything else is unknown. A permission error must never count as
    /// logout evidence, and 125 must never count as login evidence.
    static func launchctlDomain(status: Int32, output: String) -> LaunchctlDomainState {
        if status == 0 { return .exists }
        let text = output.lowercased()
        if text.contains("operation not permitted") || text.contains("permission denied") {
            return .denied
        }
        if text.contains("could not find domain") { return .absent }
        if status == 125 || text.contains("domain does not support") {
            return .inconclusive
        }
        return .unknown
    }

    /// Compares the owner of /dev/console with the account running macRDP.
    /// A missing owner is unknown, not a match.
    static func consoleDeviceOwner(_ ownerUID: uid_t?,
                                   currentUID: uid_t) -> ConsoleOwnerState {
        guard let ownerUID else { return .unknown }
        return ownerUID == currentUID ? .currentUser : .anotherUser
    }

    /// True when an entry names the account, by user ID or case-insensitively
    /// by name. An empty name never matches.
    private static func matches(_ entry: ConsoleSessionEntry, name: String,
                                userID: uid_t) -> Bool {
        if let entryID = entry.userID, entryID == userID { return true }
        guard let entryName = entry.userName, !entryName.isEmpty, !name.isEmpty else {
            return false
        }
        return entryName.caseInsensitiveCompare(name) == .orderedSame
    }

    /// Classifies SCDynamicStore's console session list. Positive evidence
    /// needs a well-formed, non-empty list with exactly one on-console
    /// session, and that session must be the current user. A target entry
    /// anywhere means the account still has a session.
    static func consoleSessionList(_ entries: [ConsoleSessionEntry]?,
                                   currentUserName: String, currentUserID: uid_t,
                                   targetUserName: String,
                                   targetUserID: uid_t) -> ConsoleSessionListState {
        guard let entries, !entries.isEmpty else { return .invalid }
        // A malformed entry makes the whole list unclear.
        guard entries.allSatisfy({
            $0.onConsole != nil && (($0.userName?.isEmpty == false) || $0.userID != nil)
        }) else { return .invalid }
        if entries.contains(where: {
            matches($0, name: targetUserName, userID: targetUserID)
        }) { return .targetPresent }
        let consoleEntries = entries.filter { $0.onConsole == true }
        guard consoleEntries.count == 1, let console = consoleEntries.first else {
            return .invalid
        }
        return matches(console, name: currentUserName, userID: currentUserID)
            ? .currentUserOnConsole : .currentUserNotOnConsole
    }

    /// Classifies UID and command name (or full command path). Only a complete, parseable table that
    /// holds exactly the current user's loginwindow and no loginwindow for
    /// the target is positive evidence. Anything malformed is invalid.
    static func loginwindowTable(_ output: String?, currentUserID: uid_t,
                                 targetUserID: uid_t) -> LoginwindowTableState {
        guard let output else { return .invalid }
        var sawCurrent = false
        var sawTarget = false
        var sawLine = false
        for line in output.split(separator: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { continue }
            sawLine = true
            let parts = trimmed.split(separator: " ", maxSplits: 1,
                                      omittingEmptySubsequences: true)
            // ps prints the nobody account's ID, 4294967294, as -2.
            guard parts.count == 2,
                  let uid = uid_t(String(parts[0]))
                    ?? Int32(String(parts[0])).map({ uid_t(bitPattern: $0) }) else {
                return .invalid
            }
            let comm = String(parts[1]).trimmingCharacters(in: .whitespaces)
            guard !comm.isEmpty else { return .invalid }
            guard comm == "loginwindow" || comm.hasSuffix("/loginwindow") else {
                continue
            }
            if uid == targetUserID { sawTarget = true }
            if uid == currentUserID { sawCurrent = true }
        }
        guard sawLine else { return .invalid }
        if sawTarget { return .targetPresent }
        return sawCurrent ? .currentUserOnly : .currentUserMissing
    }

    /// Skip history only when current evidence already forces loggedIn.
    /// Never reuse a logout result across samples or connection attempts.
    static func needsLoginwindowLog(owner: uid_t?, domain: LaunchctlDomainState?,
                                    consoleList: ConsoleSessionListState,
                                    processTable: String?, currentUserID: uid_t,
                                    targetUserID: uid_t) -> Bool {
        guard owner == targetUserID || domain == .inconclusive || consoleList == .targetPresent
        else { return false }
        // A conflicting owner has separate precedence in accountSession.
        if let owner, owner != currentUserID && owner != targetUserID && owner != 0 { return true }
        if domain == .exists { return false }
        return loginwindowTable(processTable, currentUserID: currentUserID,
                                targetUserID: targetUserID) != .targetPresent
    }

    /// Extracts the loginwindow PID that emitted a unified-log line.
    private static func loginwindowPID(in line: String) -> Int32? {
        guard let range = line.range(of: "loginwindow[") else { return nil }
        let digits = line[range.upperBound...].prefix { $0.isNumber }
        return digits.isEmpty ? nil : Int32(digits)
    }

    /// Reads `Name = value;` from a session-dictionary line.
    private static func logField(_ line: String, named name: String) -> String? {
        guard line.hasPrefix(name) else { return nil }
        let rest = line.dropFirst(name.count).trimmingCharacters(in: .whitespaces)
        guard rest.hasPrefix("=") else { return nil }
        var value = rest.dropFirst().trimmingCharacters(in: .whitespaces)
        if value.hasSuffix(";") { value.removeLast() }
        return value.isEmpty ? nil : value
    }

    /// Classifies loginwindow's unified log for the target account.
    ///
    /// Each loginwindow PID is one session: its identity comes from the
    /// `final sessionDictionary` record and its end from `LogoutComplete`.
    /// Correlating both by PID means a bare logout line can never count for an
    /// unrelated account, and a target session without a logout refuses. The
    /// result needs only the log, so it still classifies after macRDP
    /// relaunches and the original PID is gone.
    static func loginwindowLog(_ output: String?, targetUserName: String,
                               targetUserID: uid_t) -> LoginwindowLogState {
        guard let output else { return .invalid }
        var identities: [Int32: (userID: uid_t?, userName: String?)] = [:]
        var sessions: [(order: Int, pid: Int32)] = []
        var logouts: [(order: Int, pid: Int32)] = []
        var openPID: Int32?
        var openUserID: uid_t?
        var openUserName: String?
        var openAgentPID: Int32?
        var order = 0
        for line in output.split(separator: "\n", omittingEmptySubsequences: false) {
            order += 1
            let text = String(line)
            let pid = loginwindowPID(in: text)
            if text.contains("final sessionDictionary") {
                openPID = pid
                openUserID = nil
                openUserName = nil
                openAgentPID = nil
                continue
            }
            if let open = openPID {
                let trimmed = text.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("}") {
                    // A dictionary without an identity, or one whose
                    // SessionAgentPID names another process, is not evidence.
                    guard openUserID != nil || openUserName != nil else { return .invalid }
                    if let agent = openAgentPID, agent != open { return .invalid }
                    if let existing = identities[open],
                       existing.userID != openUserID || existing.userName != openUserName {
                        return .invalid
                    }
                    identities[open] = (userID: openUserID, userName: openUserName)
                    sessions.append((order: order, pid: open))
                    openPID = nil
                } else if let value = logField(trimmed, named: "UserID") {
                    openUserID = uid_t(value)
                } else if let value = logField(trimmed, named: "UserName") {
                    openUserName = value
                } else if let value = logField(trimmed, named: "SessionAgentPID") {
                    openAgentPID = Int32(value)
                }
                continue
            }
            if text.contains("LogoutComplete"), let pid {
                logouts.append((order: order, pid: pid))
            }
        }
        // A dictionary that never closed is truncated evidence.
        guard openPID == nil else { return .invalid }
        var targetPIDs = Set<Int32>()
        for (pid, identity) in identities {
            if let id = identity.userID {
                // A recorded user ID is authoritative; a matching name on a
                // different ID is a different account, never the target.
                if id == targetUserID { targetPIDs.insert(pid) }
            } else if let name = identity.userName, !name.isEmpty,
                      !targetUserName.isEmpty,
                      name.caseInsensitiveCompare(targetUserName) == .orderedSame {
                targetPIDs.insert(pid)
            }
        }
        guard !targetPIDs.isEmpty else { return .absent }
        let targetLogouts = logouts.filter { targetPIDs.contains($0.pid) }.map(\.order)
        guard let latestLogout = targetLogouts.max() else { return .loggedIn }
        if sessions.contains(where: {
            targetPIDs.contains($0.pid) && $0.order > latestLogout
        }) { return .loggedIn }
        return .loggedOut
    }

    /// Whether the target account is signed out.
    ///
    /// Any positive evidence of the target's session refuses. A GUI domain
    /// that exists or cannot be read refuses. When launchctl cleanly reports
    /// no domain, the prior rule (a clean `who`) stands. When it is
    /// inconclusive (exit 125 after logout), an allow needs every independent
    /// source to positively show the current user alone on the console:
    /// the dynamic-store session list, /dev/console ownership, the
    /// loginwindow table, and who. A target-owned /dev/console is never
    /// ignored: it needs loginwindow's own correlated logout record, plus CG
    /// agreeing that the current user is the on-console session.
    static func accountSession(whoStatus: Int32?, whoOutput: String?,
                               launchctlStatus: Int32?, launchctlOutput: String?,
                               consoleEntries: [ConsoleSessionEntry]?,
                               consoleDeviceOwnerUID: uid_t?,
                               processTableOutput: String?,
                               currentUserName: String, currentUserID: uid_t,
                               targetUserName: String,
                               targetUserID: uid_t,
                               currentSessionOnConsole: Bool? = nil,
                               currentSessionUserName: String? = nil,
                               loginwindowLogOutput: String? = nil) -> AccountSessionState {
        let domain: LaunchctlDomainState
        if let launchctlStatus, let launchctlOutput {
            domain = launchctlDomain(status: launchctlStatus, output: launchctlOutput)
        } else {
            domain = .unknown
        }
        let whoListed = whoOutput.map { whoLists($0, user: targetUserName) }
        let whoNonConsole = whoOutput.map { whoListsNonConsole($0, user: targetUserName) }
        let whoClean = whoStatus == 0 && whoListed == false
        let whoOnlyStaleConsole = whoStatus == 0 && whoListed == true && whoNonConsole == false
        let consoleList = consoleSessionList(
            consoleEntries, currentUserName: currentUserName, currentUserID: currentUserID,
            targetUserName: targetUserName, targetUserID: targetUserID)
        let soleCurrentOnConsole: Bool = {
            guard let entries = consoleEntries, !entries.isEmpty else { return false }
            var currentOnConsoleCount = 0
            for entry in entries {
                guard let onConsole = entry.onConsole else { return false }
                let hasIdentity = (entry.userName?.isEmpty == false) || entry.userID != nil
                guard hasIdentity else { return false }
                if onConsole {
                    let isCurrent = entry.userID == currentUserID
                        && entry.userName?.caseInsensitiveCompare(currentUserName) == .orderedSame
                    guard isCurrent else { return false }
                    currentOnConsoleCount += 1
                }
            }
            return currentOnConsoleCount == 1
        }()
        let loginwindows = loginwindowTable(
            processTableOutput, currentUserID: currentUserID, targetUserID: targetUserID)
        let targetOnConsole = consoleEntries?.contains {
            matches($0, name: targetUserName, userID: targetUserID) && $0.onConsole == true
        } ?? false
        if targetOnConsole { return .loggedIn }
        let logState = loginwindowLog(
            loginwindowLogOutput, targetUserName: targetUserName, targetUserID: targetUserID)
        if logState == .loggedIn { return .loggedIn }
        // /dev/console owned by a third account contradicts every allow.
        if let owner = consoleDeviceOwnerUID,
           owner != currentUserID, owner != 0, owner != targetUserID {
            return .unknown
        }
        let cgAgrees = currentSessionOnConsole == true
            && currentSessionUserName.map {
                !$0.isEmpty && $0.caseInsensitiveCompare(currentUserName) == .orderedSame
            } == true
        let targetOwnsConsoleDevice = consoleDeviceOwnerUID == targetUserID
        // The target's device ownership is only explained away by loginwindow's
        // own per-session logout record, with no newer login, while CG and the
        // dynamic store agree the current user is the sole on-console session
        // and no live GUI domain or target loginwindow remains.
        let staleTargetProvenGone = targetOwnsConsoleDevice
            && cgAgrees
            && soleCurrentOnConsole
            && loginwindows == .currentUserOnly
            && logState == .loggedOut
            && (domain == .absent || domain == .inconclusive)
            && (whoClean || whoOnlyStaleConsole)
        // macOS 26.5 can leave /dev/console owned by root (0) and keep a stale
        // off-console SessionInfo entry for a Screen Sharing virtual user even
        // after loginwindow and gui/<uid> have cleanly exited. Never allow
        // another non-root user owning /dev/console. A target-owned device
        // needs the correlated logout proof above.
        let consoleDeviceSafe = consoleDeviceOwnerUID == currentUserID
            || consoleDeviceOwnerUID == 0
            || staleTargetProvenGone
        let liveSourcesProveLoggedOut =
            soleCurrentOnConsole
            && consoleDeviceSafe
            && loginwindows == .currentUserOnly

        // Any positive live evidence that the target has a session refuses.
        // Stale `user console` utmpx / off-console SessionInfo records are
        // tolerated only when launchctl shows no live GUI domain AND every live
        // kernel source (sole on-console current user, /dev/console not owned
        // by another user, and loginwindow table) proves target is gone.
        if domain == .exists
            || loginwindows == .targetPresent
            || whoNonConsole == true
            || (consoleList == .targetPresent && !liveSourcesProveLoggedOut)
            || (whoListed == true && !(whoOnlyStaleConsole && liveSourcesProveLoggedOut)) {
            return .loggedIn
        }
        // /dev/console still belongs to the target and the independent logout
        // proof did not hold: refuse instead of ignoring the device.
        if targetOwnsConsoleDevice && !staleTargetProvenGone {
            return .unknown
        }
        switch domain {
        case .denied, .unknown:
            return .unknown
        case .absent:
            return (whoClean || (whoOnlyStaleConsole && liveSourcesProveLoggedOut)) ? .loggedOut : .unknown
        case .inconclusive:
            guard whoStatus == 0,
                  whoClean || whoOnlyStaleConsole,
                  liveSourcesProveLoggedOut else { return .unknown }
            return .loggedOut
        case .exists:
            return .loggedIn
        }
    }

    static func decide(console: ConsoleSessionState, owner: ConsoleOwnerState,
                       targetIsCurrentUser: Bool,
                       target: AccountSessionState) -> FixedResolutionDecision {
        if targetIsCurrentUser {
            return .refuse("Fixed resolution needs a different account from the one on this Mac.")
        }
        switch console {
        case .unknown:
            return .refuse("macRDP can’t confirm that this is the session on the physical display, so it won’t request a fixed resolution.")
        case .offConsole:
            return .refuse("macRDP is not running in the session on the physical display. Switch back to that session before using a fixed resolution.")
        case .onConsole:
            break
        }
        switch owner {
        case .unknown:
            return .refuse("macRDP can’t confirm which account owns the physical display, so it won’t request a fixed resolution.")
        case .anotherUser:
            return .refuse("Another account owns the physical display. Switch back to it before using a fixed resolution.")
        case .currentUser:
            break
        }
        switch target {
        case .unknown:
            return .refuse("macRDP can’t confirm that the account is logged out. Fixed resolution is refused when that is unknown.")
        case .loggedIn:
            return .attach
        case .loggedOut:
            return .proceed
        }
    }
}
// END fixed-resolution-guard

#if RMACDP_EXPERIMENTAL
// BEGIN agent-setup
/// The background agent that runs inside the second account. It shows where
/// that account's pointer is, removes the Screen Sharing display if the
/// account signs out by itself, and can close the account's apps.
///
/// Its files keep the names earlier builds gave them, so setup replaces an
/// older agent instead of adding a second one.
enum AgentSetup {
    /// Plain macOS short account name check (prevents shell/AppleScript injection).
    static func isPlainShortName(_ name: String) -> Bool {
        guard !name.isEmpty, !name.hasPrefix("-") else { return false }
        return name.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "." || scalar == "_" || scalar == "-"
        }
    }

    // Discover ordinary home folders only. Keep custom home locations usable by typing.
    static func accountChoices(recent: [String], homes: [String], current: uid_t,
                               lookup: (String) -> (uid_t, String)?) -> [String] {
        var seen = Set<String>()
        var choices = [String]()
        for name in recent + homes.sorted(by: { $0.localizedStandardCompare($1) == .orderedAscending }) {
            guard isPlainShortName(name), !seen.contains(name.lowercased()),
                  let (uid, home) = lookup(name), uid >= 501, uid != current,
                  recent.contains(name) || home == "/Users/" + name else { continue }
            seen.insert(name.lowercased())
            choices.append(name)
        }
        return choices
    }

    case invalid, install, repair, update, ready
    static let agent = "/usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app"
    static let support = "/Library/Application Support/RmacDP"
    var title: String {
        switch self {
        case .invalid: return "Background Agent"
        case .install: return "Set Up Agent"
        case .repair: return "Repair Agent"
        case .update: return "Update Agent"
        case .ready: return "Agent Ready"
        }
    }
    var help: String {
        switch self {
        case .invalid: return "Select a different local user account to set up its background agent."
        case .install: return "The background agent isn’t set up for this account. It shows the account’s own pointer and prevents a known screen freeze if the account signs out."
        case .repair: return "The background agent’s files are missing. Run setup to repair it."
        case .update: return "This account has an agent from an earlier version, or one set up by a different account. Update it so macRDP can close the account’s apps."
        case .ready: return "The background agent is set up for this account."
        }
    }
    /// `controller` is the account allowed to ask this agent to close apps. The
    /// installer records it, and agents from earlier versions have no record.
    static func classify(installed: Bool, files: Bool, controller: uid_t?, current: uid_t) -> Self {
        guard installed else { return .install }
        guard files else { return .repair }
        return controller == current ? .ready : .update
    }
    static func regular(_ path: String, owner: uid_t) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0 && st.st_uid == owner && st.st_mode & S_IFMT == S_IFREG
            && st.st_mode & 0o022 == 0
    }
    static func inspect(_ name: String) -> Self {
        guard isPlainShortName(name), let uid = getpwnam(name)?.pointee.pw_uid,
              uid >= 501, uid != getuid() else { return .invalid }
        let executable = agent + "/Contents/MacOS/RmacDP Logout Agent"
        let record = support + "/controller-\(uid)"
        let controller = regular(record, owner: 0)
            ? (try? String(contentsOfFile: record, encoding: .utf8))
                .flatMap { uid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) } : nil
        return classify(installed: regular(support + "/installed-\(uid)", owner: 0),
                        files: regular(executable, owner: 0)
                            && FileManager.default.isExecutableFile(atPath: executable),
                        controller: controller, current: getuid())
    }

    static func arguments(bundle: URL, target: String, invoker: String) -> [String]? {
        let installer = bundle.appendingPathComponent("Contents/Resources/AgentSetup/install-agent.sh").path
        let agentPath = bundle.appendingPathComponent("Contents/Helpers/RmacDP Logout Agent.app").path
        guard target != invoker, isPlainShortName(target), isPlainShortName(invoker),
              FileManager.default.fileExists(atPath: installer),
              FileManager.default.fileExists(atPath: agentPath + "/Contents/MacOS/RmacDP Logout Agent") else { return nil }
        // Pass all user-controlled paths as argv, never as AppleScript source.
        return ["-e", """
            on run argv
                set cmd to "/bin/bash " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " --invoker " & quoted form of (item 4 of argv)
                do shell script cmd with administrator privileges with prompt "Install the macRDP background agent."
            end run
            """, installer, target, agentPath, invoker]
    }
}
// END agent-setup

// BEGIN close-apps-request
/// Asks the agent in the second account to close that account's apps. The
/// account stays signed in: signing it out while Screen Sharing is or was
/// attached triggers macOS bugs that can freeze the screen or keep a system
/// service busy until a restart.
enum CloseAppsRequest {
    /// Any account can write here, so each side checks who owns the file.
    static func requestPath(_ uid: uid_t, directory: String = AgentSetup.support + "/acks") -> String {
        directory + "/close-apps-\(uid)"
    }
    static func answerPath(_ uid: uid_t, directory: String = AgentSetup.support + "/acks") -> String {
        directory + "/close-apps-answer-\(uid)"
    }
    static func text(nonce: String, now: Date = Date()) -> String {
        "\(nonce):\(Int(now.timeIntervalSince1970))\n"
    }
    /// How many apps are still open, or nil if this isn't the answer to `nonce`.
    static func remaining(_ answer: String, nonce: String) -> Int? {
        let parts = answer.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ":")
        guard parts.count == 2, parts[0] == nonce else { return nil }
        return Int(parts[1])
    }
}
// END close-apps-request
#endif


// BEGIN foreign-input-translator
/// Pure Foundation-only translation for cross-user synthetic input intercepted
/// by `ForeignInputShield`. Compiles standalone for offline Swift unit tests.
enum ForeignInputEvent: Equatable {
    case mouse(x: Int, y: Int, mask: Int)
    case key(keysym: UInt32, down: Bool)
    case scroll(x: Int, y: Int, dx: Int, dy: Int)

    func jsonString() -> String? {
        let dict: [String: Any]
        switch self {
        case .mouse(let x, let y, let mask):
            dict = ["kind": "mouse", "x": x, "y": y, "mask": mask]
        case .key(let keysym, let down):
            dict = ["kind": "key", "keysym": keysym, "down": down]
        case .scroll(let x, let y, let dx, let dy):
            dict = ["kind": "scroll", "x": x, "y": y, "dx": dx, "dy": dy]
        }
        guard let data = try? JSONSerialization.data(
            withJSONObject: dict, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        return text
    }
}

struct ForeignInputTranslator {
    enum MouseAction {
        case leftDown, leftUp, leftDragged
        case rightDown, rightUp, rightDragged
        case otherDown, otherUp, otherDragged
        case moved
    }

    // CGEventFlags raw masks (copied as UInt64 so this block stays Foundation-only).
    static let flagAlphaShift: UInt64 = 0x00010000
    static let flagShift: UInt64      = 0x00020000
    static let flagControl: UInt64    = 0x00040000
    static let flagAlternate: UInt64  = 0x00080000
    static let flagCommand: UInt64    = 0x00100000

    private var buttonMasks: [uid_t: Int] = [:]
    private var lastMousePosition: [uid_t: (x: Int, y: Int)] = [:]
    private var activeKeysyms: [uid_t: [Int64: UInt32]] = [:]
    private var modifierDown: [uid_t: Set<Int64>] = [:]

    static func shouldDrop(sourcePID: Int64, sourceUID: Int64, currentUID: uid_t) -> Bool {
        sourcePID > 0 && sourceUID > 0 && sourceUID != Int64(currentUID)
    }

    mutating func reset(uid: uid_t) {
        buttonMasks.removeValue(forKey: uid)
        lastMousePosition.removeValue(forKey: uid)
        activeKeysyms.removeValue(forKey: uid)
        modifierDown.removeValue(forKey: uid)
    }

    mutating func resetAll() {
        buttonMasks.removeAll()
        lastMousePosition.removeAll()
        activeKeysyms.removeAll()
        modifierDown.removeAll()
    }

    /// Returns release events for every currently held key, modifier, and mouse
    /// button for `uid`, then clears that `uid`'s tracked state.
    mutating func drainReleaseEvents(for uid: uid_t) -> [ForeignInputEvent] {
        var releases: [ForeignInputEvent] = []
        if let keys = activeKeysyms.removeValue(forKey: uid) {
            for keysym in keys.values.sorted() {
                releases.append(.key(keysym: keysym, down: false))
            }
        }
        if let mods = modifierDown.removeValue(forKey: uid) {
            for keyCode in mods.sorted() {
                if let keysym = Self.keysym(forKeyCode: keyCode, shift: false) {
                    releases.append(.key(keysym: keysym, down: false))
                }
            }
        }
        if let mask = buttonMasks.removeValue(forKey: uid), mask != 0 {
            let pos = lastMousePosition[uid] ?? (x: 0, y: 0)
            releases.append(.mouse(x: pos.x, y: pos.y, mask: 0))
        }
        lastMousePosition.removeValue(forKey: uid)
        return releases
    }

    /// Returns release events grouped by UID for all tracked accounts and clears state.
    mutating func drainAllReleaseEvents() -> [uid_t: [ForeignInputEvent]] {
        let uids = Set(activeKeysyms.keys)
            .union(modifierDown.keys)
            .union(buttonMasks.keys)
        var result: [uid_t: [ForeignInputEvent]] = [:]
        for uid in uids {
            let events = drainReleaseEvents(for: uid)
            if !events.isEmpty {
                result[uid] = events
            }
        }
        return result
    }

    /// Tracks per-UID mouse button state in ARD/macOS bit order:
    /// bit 0 = left, bit 1 = right, bit 2 = middle/other.
    mutating func translateMouse(uid: uid_t, action: MouseAction, x: Double, y: Double) -> ForeignInputEvent {
        var mask = buttonMasks[uid] ?? 0
        switch action {
        case .leftDown:     mask |= 0x01
        case .leftUp:       mask &= ~0x01
        case .leftDragged:  mask |= 0x01
        case .rightDown:    mask |= 0x02
        case .rightUp:      mask &= ~0x02
        case .rightDragged: mask |= 0x02
        case .otherDown:    mask |= 0x04
        case .otherUp:      mask &= ~0x04
        case .otherDragged: mask |= 0x04
        case .moved:        break
        }
        buttonMasks[uid] = mask
        let rx = Int(x.rounded())
        let ry = Int(y.rounded())
        lastMousePosition[uid] = (x: rx, y: ry)
        return .mouse(x: rx, y: ry, mask: mask)
    }

    mutating func translateKey(uid: uid_t, keyCode: Int64, down: Bool, flagsRaw: UInt64) -> ForeignInputEvent? {
        let shift = (flagsRaw & Self.flagShift) != 0
        if down {
            guard let keysym = Self.keysym(forKeyCode: keyCode, shift: shift) else {
                return nil
            }
            activeKeysyms[uid, default: [:]][keyCode] = keysym
            return .key(keysym: keysym, down: true)
        }
        if let active = activeKeysyms[uid]?.removeValue(forKey: keyCode) {
            return .key(keysym: active, down: false)
        }
        guard let keysym = Self.keysym(forKeyCode: keyCode, shift: shift) else {
            return nil
        }
        return .key(keysym: keysym, down: false)
    }

    mutating func translateFlagsChanged(uid: uid_t, keyCode: Int64, flagsRaw: UInt64) -> [ForeignInputEvent] {
        // Caps Lock toggles on press in X11/ARD; emit press + release pair.
        if keyCode == 0x39 {
            return [
                .key(keysym: 0xFFE5, down: true),
                .key(keysym: 0xFFE5, down: false),
            ]
        }
        let mapping: (keysym: UInt32, flag: UInt64)?
        switch keyCode {
        case 0x38: mapping = (0xFFE1, Self.flagShift)      // Left Shift
        case 0x3C: mapping = (0xFFE2, Self.flagShift)      // Right Shift
        case 0x3B: mapping = (0xFFE3, Self.flagControl)    // Left Control
        case 0x3E: mapping = (0xFFE4, Self.flagControl)    // Right Control
        case 0x3A: mapping = (0xFFE9, Self.flagAlternate)  // Left Option/Alt
        case 0x3D: mapping = (0xFFEA, Self.flagAlternate)  // Right Option/Alt
        case 0x37: mapping = (0xFFEB, Self.flagCommand)    // Left Command/Super
        case 0x36: mapping = (0xFFEC, Self.flagCommand)    // Right Command/Super
        default:   mapping = nil
        }
        guard let mapping else { return [] }
        var held = modifierDown[uid, default: []]
        if held.contains(keyCode) {
            held.remove(keyCode)
            modifierDown[uid] = held
            return [.key(keysym: mapping.keysym, down: false)]
        }
        // Only treat as pressed if the corresponding aggregate flag is set
        // (avoids inverting state if a modifier was already held at startup).
        if (flagsRaw & mapping.flag) != 0 {
            held.insert(keyCode)
            modifierDown[uid] = held
            return [.key(keysym: mapping.keysym, down: true)]
        }
        return [.key(keysym: mapping.keysym, down: false)]
    }

    func translateScroll(x: Double, y: Double, dx: Int64, dy: Int64) -> ForeignInputEvent {
        .scroll(x: Int(x.rounded()), y: Int(y.rounded()), dx: Int(dx), dy: Int(dy))
    }

    /// Maps macOS ANSI virtual keycodes (`kVK_*`) to X11 keysyms for RFB.
    static func keysym(forKeyCode keyCode: Int64, shift: Bool = false) -> UInt32? {
        switch keyCode {
        // Letters (ANSI)
        case 0x00: return shift ? 0x41 : 0x61 // A
        case 0x0B: return shift ? 0x42 : 0x62 // B
        case 0x08: return shift ? 0x43 : 0x63 // C
        case 0x02: return shift ? 0x44 : 0x64 // D
        case 0x0E: return shift ? 0x45 : 0x65 // E
        case 0x03: return shift ? 0x46 : 0x66 // F
        case 0x05: return shift ? 0x47 : 0x67 // G
        case 0x04: return shift ? 0x48 : 0x68 // H
        case 0x22: return shift ? 0x49 : 0x69 // I
        case 0x26: return shift ? 0x4A : 0x6A // J
        case 0x28: return shift ? 0x4B : 0x6B // K
        case 0x25: return shift ? 0x4C : 0x6C // L
        case 0x2E: return shift ? 0x4D : 0x6D // M
        case 0x2D: return shift ? 0x4E : 0x6E // N
        case 0x1F: return shift ? 0x4F : 0x6F // O
        case 0x23: return shift ? 0x50 : 0x70 // P
        case 0x0C: return shift ? 0x51 : 0x71 // Q
        case 0x0F: return shift ? 0x52 : 0x72 // R
        case 0x01: return shift ? 0x53 : 0x73 // S
        case 0x11: return shift ? 0x54 : 0x74 // T
        case 0x20: return shift ? 0x55 : 0x75 // U
        case 0x09: return shift ? 0x56 : 0x76 // V
        case 0x0D: return shift ? 0x57 : 0x77 // W
        case 0x07: return shift ? 0x58 : 0x78 // X
        case 0x10: return shift ? 0x59 : 0x79 // Y
        case 0x06: return shift ? 0x5A : 0x7A // Z
        // Digits (ANSI top row)
        case 0x1D: return shift ? 0x29 : 0x30 // 0 / )
        case 0x12: return shift ? 0x21 : 0x31 // 1 / !
        case 0x13: return shift ? 0x40 : 0x32 // 2 / @
        case 0x14: return shift ? 0x23 : 0x33 // 3 / #
        case 0x15: return shift ? 0x24 : 0x34 // 4 / $
        case 0x17: return shift ? 0x25 : 0x35 // 5 / %
        case 0x16: return shift ? 0x5E : 0x36 // 6 / ^
        case 0x1A: return shift ? 0x26 : 0x37 // 7 / &
        case 0x1C: return shift ? 0x2A : 0x38 // 8 / *
        case 0x19: return shift ? 0x28 : 0x39 // 9 / (
        // Punctuation (ANSI)
        case 0x1B: return shift ? 0x5F : 0x2D // - / _
        case 0x18: return shift ? 0x2B : 0x3D // = / +
        case 0x21: return shift ? 0x7B : 0x5B // [ / {
        case 0x1E: return shift ? 0x7D : 0x5D // ] / }
        case 0x2A: return shift ? 0x7C : 0x5C // \ / |
        case 0x29: return shift ? 0x3A : 0x3B // ; / :
        case 0x27: return shift ? 0x22 : 0x27 // ' / "
        case 0x2B: return shift ? 0x3C : 0x2C // , / <
        case 0x2F: return shift ? 0x3E : 0x2E // . / >
        case 0x2C: return shift ? 0x3F : 0x2F // / / ?
        case 0x32: return shift ? 0x7E : 0x60 // ` / ~
        // Control & navigation
        case 0x24: return 0xFF0D // Return
        case 0x30: return 0xFF09 // Tab
        case 0x31: return 0x0020 // Space
        case 0x33: return 0xFF08 // BackSpace
        case 0x35: return 0xFF1B // Escape
        case 0x75: return 0xFFFF // Forward Delete
        case 0x73: return 0xFF50 // Home
        case 0x77: return 0xFF57 // End
        case 0x74: return 0xFF55 // Page Up
        case 0x79: return 0xFF56 // Page Down
        case 0x7B: return 0xFF51 // Left
        case 0x7C: return 0xFF53 // Right
        case 0x7D: return 0xFF54 // Down
        case 0x7E: return 0xFF52 // Up
        // Function keys
        case 0x7A: return 0xFFBE // F1
        case 0x78: return 0xFFBF // F2
        case 0x63: return 0xFFC0 // F3
        case 0x76: return 0xFFC1 // F4
        case 0x60: return 0xFFC2 // F5
        case 0x61: return 0xFFC3 // F6
        case 0x62: return 0xFFC4 // F7
        case 0x64: return 0xFFC5 // F8
        case 0x65: return 0xFFC6 // F9
        case 0x6D: return 0xFFC7 // F10
        case 0x67: return 0xFFC8 // F11
        case 0x6F: return 0xFFC9 // F12
        // Numpad
        case 0x52: return 0xFFB0 // KP_0
        case 0x53: return 0xFFB1 // KP_1
        case 0x54: return 0xFFB2 // KP_2
        case 0x55: return 0xFFB3 // KP_3
        case 0x56: return 0xFFB4 // KP_4
        case 0x57: return 0xFFB5 // KP_5
        case 0x58: return 0xFFB6 // KP_6
        case 0x59: return 0xFFB7 // KP_7
        case 0x5B: return 0xFFB8 // KP_8
        case 0x5C: return 0xFFB9 // KP_9
        case 0x41: return 0xFFAE // KP_Decimal
        case 0x43: return 0xFFAA // KP_Multiply
        case 0x45: return 0xFFAB // KP_Add
        case 0x4B: return 0xFFAF // KP_Divide
        case 0x4E: return 0xFFAD // KP_Subtract
        case 0x4C: return 0xFF8D // KP_Enter
        case 0x51: return 0xFFBD // KP_Equal
        // Modifiers
        case 0x38: return 0xFFE1 // Shift_L
        case 0x3C: return 0xFFE2 // Shift_R
        case 0x3B: return 0xFFE3 // Control_L
        case 0x3E: return 0xFFE4 // Control_R
        case 0x39: return 0xFFE5 // Caps_Lock
        case 0x3A: return 0xFFE9 // Alt_L
        case 0x3D: return 0xFFEA // Alt_R
        case 0x37: return 0xFFEB // Super_L (Command)
        case 0x36: return 0xFFEC // Super_R (Command)
        default:   return nil
        }
    }
}
// END foreign-input-translator

/// HID-level CGEventTap (with session-tap fallback) running on a dedicated
/// high-priority runloop thread. Drops synthetic keyboard/mouse events
/// originating from another macOS user account (e.g. a macro running in `test`
/// calling `CGEventPost(kCGHIDEventTap, ...)`) BEFORE WindowServer merges them
/// into the shared HID button/key state, and forwards them in batches over
/// macRDP's RFB connection into that account's remote desktop viewer. Because
/// Apple's ScreensharingAgent injects RFB events with `kCGSessionEventTap`,
/// forwarded events stay inside the remote session and never loop back.
final class ForeignInputShield {
    private let stateLock = NSLock()
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var tapRunLoop: CFRunLoop?
    private var tapThread: Thread?
    private let currentUID = getuid()
    private var prompted = false
    private var translator = ForeignInputTranslator()
    private var pendingByUID: [uid_t: [String]] = [:]
    private var drainScheduled = false
    private var focusedViewerUID: uid_t?
    private var interceptedLocalKeyCodes: Set<Int64> = []
    // F1–F12 presses already forwarded to a viewer, so their release goes to the
    // same account even if focus or the forwarding toggle changes first.
    private var forwardedKeyPresses: [Int64: (uid: uid_t, keysym: UInt32)] = [:]

    // Remember the physical modifier separately from the one held over RFB.
    private var switcher: (uid: uid_t, trigger: CGEventFlags, remoteKey: UInt32)?
    private var shortcutsEnabled = true

    var forwardFocusedShortcuts: Bool {
        get {
            stateLock.lock()
            defer { stateLock.unlock() }
            return shortcutsEnabled
        }
        set {
            stateLock.lock()
            shortcutsEnabled = newValue
            if !newValue {
                releaseSwitcherLocked()
                releaseFunctionKeysLocked()
            }
            stateLock.unlock()
        }
    }

    /// Invoked asynchronously on the main queue with `(sourceUID, jsonArrayPayload)`
    /// for each batch of dropped foreign events that have an RFB translation.
    var onForwardBatch: ((uid_t, String) -> Void)?
    /// Invoked on the main queue when ⌘V is pressed inside a focused viewer.
    var onPasteShortcut: ((uid_t) -> Void)?

    func setFocusedViewerUID(_ uid: uid_t?) {
        stateLock.lock()
        if uid != focusedViewerUID {
            releaseSwitcherLocked()
            releaseFunctionKeysLocked()
            interceptedLocalKeyCodes.removeAll()
        }
        focusedViewerUID = uid
        stateLock.unlock()
    }

    // Don’t rely on a physical key-up arriving after a focus change or pause.
    private var releasedFunctionKeys = Set<Int64>()
    private func releaseFunctionKeysLocked() {
        for (id, press) in forwardedKeyPresses {
            releasedFunctionKeys.insert(id)
            sendRemoteFunctionKey(uid: press.uid, keysym: press.keysym,
                                  down: false, requireActive: false)
        }
        forwardedKeyPresses.removeAll()
    }

    private func releaseSwitcherLocked() {
        guard let held = switcher else { return }
        switcher = nil
        DispatchQueue.main.async { [weak self] in
            self?.onForwardBatch?(held.uid, "[{\"kind\":\"key\",\"keysym\":\(held.remoteKey),\"down\":false}]")
        }
    }

    var isActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return tap != nil
    }

    static func shouldDrop(sourcePID: Int64, sourceUID: Int64, currentUID: uid_t) -> Bool {
        ForeignInputTranslator.shouldDrop(sourcePID: sourcePID, sourceUID: sourceUID, currentUID: currentUID)
    }

    func reset(uid: uid_t) {
        stateLock.lock()
        let releases = translator.drainReleaseEvents(for: uid)
        pendingByUID.removeValue(forKey: uid)
        stateLock.unlock()
        flushReleaseEvents([uid: releases])
    }

    func resetAll() {
        stateLock.lock()
        let releases = translator.drainAllReleaseEvents()
        pendingByUID.removeAll()
        stateLock.unlock()
        flushReleaseEvents(releases)
    }

    private func flushReleaseEvents(_ releases: [uid_t: [ForeignInputEvent]]) {
        let nonEmpty = releases.compactMap { uid, events -> (uid_t, String)? in
            let encoded = events.compactMap { $0.jsonString() }
            guard !encoded.isEmpty else { return nil }
            return (uid, "[" + encoded.joined(separator: ",") + "]")
        }
        guard !nonEmpty.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let forward = self?.onForwardBatch else { return }
            for (uid, jsonArray) in nonEmpty {
                forward(uid, jsonArray)
            }
        }
    }

    @discardableResult
    func start(promptForAccessibility: Bool) -> Bool {
        if isActive { return true }
        let mask: CGEventMask =
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.keyUp.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue) |
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.leftMouseUp.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.rightMouseUp.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.otherMouseUp.rawValue) |
            (1 << CGEventType.otherMouseDragged.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue)

        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let userInfo else { return Unmanaged.passUnretained(event) }
            let shield = Unmanaged<ForeignInputShield>.fromOpaque(userInfo).takeUnretainedValue()
            if type == .tapDisabledByUserInput {
                // System Settings or the user revoked/disabled the tap — never
                // fight WindowServer by re-enabling it. Tear down cleanly.
                DispatchQueue.main.async { [weak shield] in
                    shield?.stop()
                }
                return Unmanaged.passUnretained(event)
            }
            if type == .tapDisabledByTimeout {
                if AXIsProcessTrusted() {
                    shield.reenableTap()
                } else {
                    DispatchQueue.main.async { [weak shield] in
                        shield?.stop()
                    }
                }
                return Unmanaged.passUnretained(event)
            }
            let srcPID = event.getIntegerValueField(.eventSourceUnixProcessID)
            let srcUID = event.getIntegerValueField(.eventSourceUserID)
            if ForeignInputShield.shouldDrop(sourcePID: srcPID, sourceUID: srcUID,
                                             currentUID: shield.currentUID) {

                shield.enqueueForeignEvent(type: type, event: event, uid: uid_t(srcUID))
                return nil
            }
            if shield.handleFocusedViewerShortcut(type: type, event: event) {
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        let ready = DispatchSemaphore(value: 0)

        let thread = Thread { [weak self] in
            guard let self else {
                ready.signal()
                return
            }
            let userInfo = Unmanaged.passUnretained(self).toOpaque()
            // Prefer .cghidEventTap so leaked kCGHIDEventTap clicks/keys are
            // dropped before mutating WindowServer's shared HID button state.
            let created = CGEvent.tapCreate(
                tap: .cghidEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: userInfo
            ) ?? CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: userInfo
            )

            guard let created else {
                ready.signal()
                return
            }

            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, created, 0)
            let runLoop = CFRunLoopGetCurrent()
            CFRunLoopAddSource(runLoop, source, .commonModes)
            CGEvent.tapEnable(tap: created, enable: true)

            self.stateLock.lock()
            self.tap = created
            self.runLoopSource = source
            self.tapRunLoop = runLoop
            self.stateLock.unlock()

            ready.signal()
            CFRunLoopRun()
        }
        thread.name = "rmacdp.foreign-input-shield"
        thread.qualityOfService = .userInteractive
        stateLock.lock()
        tapThread = thread
        stateLock.unlock()
        thread.start()
        ready.wait()

        let started = isActive
        if !started {
            stateLock.lock()
            tapThread = nil
            stateLock.unlock()
            if promptForAccessibility && !prompted {
                prompted = true
                let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(opts)
            }
            return false
        }
        return true
    }

    private func reenableTap() {
        stateLock.lock()
        let activeTap = tap
        stateLock.unlock()
        if let activeTap {
            CGEvent.tapEnable(tap: activeTap, enable: true)
        }
    }

    func handleFocusedViewerShortcut(type: CGEventType, event: CGEvent) -> Bool {
        if type == .flagsChanged {
            let flags = event.flags
            stateLock.lock()
            if let held = switcher, !flags.contains(held.trigger) { releaseSwitcherLocked() }
            stateLock.unlock()
            return false
        }

        guard type == .keyDown || type == .keyUp else { return false }
        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        stateLock.lock()
        let enabled = shortcutsEnabled
        let targetUID = focusedViewerUID
        let wasIntercepted = interceptedLocalKeyCodes.contains(keyCode)
        stateLock.unlock()

        // Only real F1–F12 key events. Media controls stay local, and the
        // viewer's normal keyboard path retains the physical modifier state.
        if let keysym = ForeignInputTranslator.keysym(forKeyCode: keyCode),
           (0xFFBE...0xFFC9).contains(keysym) {
            return forwardFunctionKey(id: keyCode, keysym: keysym, down: type == .keyDown,
                                      repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        }

        if type == .keyUp {
            guard wasIntercepted else { return false }
            stateLock.lock()
            interceptedLocalKeyCodes.remove(keyCode)
            stateLock.unlock()
            return true
        }

        guard enabled, let uid = targetUID else { return false }
        let flags = event.flags
        let hasCmd = flags.contains(.maskCommand)
        let hasOpt = flags.contains(.maskAlternate)
        let hasCtrl = flags.contains(.maskControl)
        let hasShift = flags.contains(.maskShift)

        // Never intercept macRDP's own Quit (⌘Q) or Disconnect All (⌘⇧D).
        if hasCmd && keyCode == 0x0C { return false }
        if hasCmd && hasShift && keyCode == 0x02 { return false }

        // ⌘V -> sync Mac clipboard then paste on remote desktop.
        if hasCmd && !hasOpt && !hasCtrl && !hasShift && keyCode == 0x09 {
            stateLock.lock()
            interceptedLocalKeyCodes.insert(keyCode)
            stateLock.unlock()
            DispatchQueue.main.async { [weak self] in
                self?.onPasteShortcut?(uid)
            }
            return true
        }

        // Keep the remote switcher open between Tab presses, including reverse steps.
        // Control-Tab cycles tabs inside apps that support it.
        if keyCode == 0x30 && [hasOpt, hasCmd, hasCtrl].filter({ $0 }).count == 1 {
            let trigger: CGEventFlags = hasCtrl ? .maskControl : (hasCmd ? .maskCommand : .maskAlternate)
            let remoteKey: UInt32 = hasCtrl ? 0xFFE3 : 0xFFEB
            stateLock.lock()
            defer { stateLock.unlock() }
            guard shortcutsEnabled, focusedViewerUID == uid else { return false }
            interceptedLocalKeyCodes.insert(keyCode)
            if switcher?.trigger != trigger { releaseSwitcherLocked() }
            let firstTap = switcher == nil
            switcher = (uid, trigger, remoteKey)
            // Queue before unlocking so a fast release cannot overtake the press.
            sendRemoteAppSwitcherStep(uid: uid, firstTap: firstTap, remoteKey: remoteKey,
                                      releaseAltFirst: hasOpt || hasCmd, shift: hasShift)
            return true
        }

        // Translate the physical key once. Shift belongs in the modifier
        // sequence, so e.g. Shift+/ sends Shift and slash rather than '?'.
        guard hasCmd || hasOpt || hasCtrl,
              let keysym = ForeignInputTranslator.keysym(forKeyCode: keyCode) else { return false }
        stateLock.lock()
        defer { stateLock.unlock() }
        guard shortcutsEnabled, focusedViewerUID == uid else { return false }
        releaseSwitcherLocked()
        interceptedLocalKeyCodes.insert(keyCode)
        sendRemoteShortcut(uid: uid, keysym: keysym, flags: flags)
        return true
    }

    private func forwardFunctionKey(id: Int64, keysym: UInt32, down: Bool,
                                    repeating: Bool) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        if !down {
            if releasedFunctionKeys.remove(id) != nil { return true }
            guard let press = forwardedKeyPresses.removeValue(forKey: id) else { return false }
            sendRemoteFunctionKey(uid: press.uid, keysym: press.keysym,
                                  down: false, requireActive: false)
            return true
        }
        // Holding a macro toggle must not fire it repeatedly or start a second
        // macro after switching windows.
        if forwardedKeyPresses[id] != nil { return true }
        if repeating { return releasedFunctionKeys.contains(id) }
        releasedFunctionKeys.remove(id)
        guard shortcutsEnabled, let uid = focusedViewerUID else { return false }
        forwardedKeyPresses[id] = (uid, keysym)
        sendRemoteFunctionKey(uid: uid, keysym: keysym, down: true, requireActive: true)
        return true
    }

    /// Sends one plain key event. Releases skip the active check so a press
    /// that was forwarded can always be balanced even after focus changes.
    private func sendRemoteFunctionKey(uid: uid_t, keysym: UInt32, down: Bool, requireActive: Bool) {
        let payload = "[{\"kind\":\"key\",\"keysym\":\(keysym),\"down\":\(down)}]"
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if requireActive && !self.shortcutTargetIsActive(uid) { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    private func shortcutTargetIsActive(_ uid: uid_t) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return shortcutsEnabled && focusedViewerUID == uid
    }

    private func sendRemoteAppSwitcherStep(uid: uid_t, firstTap: Bool, remoteKey: UInt32, releaseAltFirst: Bool, shift: Bool) {
        var downEvents: [String] = []
        if firstTap {
            // noVNC on macOS maps physical Command/Option to Alt or Mode_switch.
            // Clear those before sending the native remote Command chord.
            if releaseAltFirst {
                for key in [0xFFE9, 0xFFEA, 0xFF7E, 0xFE03] {
                    downEvents.append("{\"kind\":\"key\",\"keysym\":\(key),\"down\":false}")
                }
            }
            downEvents.append("{\"kind\":\"key\",\"keysym\":\(remoteKey),\"down\":true}")
        }
        if shift { downEvents.append("{\"kind\":\"key\",\"keysym\":65505,\"down\":true}") }
        downEvents.append("{\"kind\":\"key\",\"keysym\":65289,\"down\":true}")
        var upEvents: [String] = []
        upEvents.append("{\"kind\":\"key\",\"keysym\":65289,\"down\":false}")
        if shift { upEvents.append("{\"kind\":\"key\",\"keysym\":65505,\"down\":false}") }
        let payload = "[" + (downEvents + upEvents).joined(separator: ",") + "]"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.shortcutTargetIsActive(uid) else { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    private func sendRemoteShortcut(uid: uid_t, keysym: UInt32, flags: CGEventFlags) {
        var keys: [UInt32] = []
        if flags.contains(.maskCommand) { keys.append(0xFFEB) }
        if flags.contains(.maskControl) { keys.append(0xFFE3) }
        if flags.contains(.maskAlternate) { keys.append(0xFFE9) }
        if flags.contains(.maskShift) { keys.append(0xFFE1) }
        keys.append(keysym)

        // WebKit can miss key-up while Command is down. Send one balanced
        // batch, including releases for noVNC's remapped Mac modifiers.
        func event(_ key: UInt32, down: Bool) -> String {
            #"{"kind":"key","keysym":\#(key),"down":\#(down)}"#
        }
        var events: [String] = []
        if flags.contains(.maskCommand) || flags.contains(.maskAlternate) {
            events = [0xFFE9, 0xFFEA, 0xFF7E, 0xFE03].map { event($0, down: false) }
        }
        events += keys.map { event($0, down: true) }
        events += keys.reversed().map { event($0, down: false) }
        let payload = "[" + events.joined(separator: ",") + "]"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.shortcutTargetIsActive(uid) else { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    private func enqueueForeignEvent(type: CGEventType, event: CGEvent, uid: uid_t) {
        let shouldScheduleDrain: Bool
        stateLock.lock()
        let translated = translateLocked(type: type, event: event, uid: uid)
        let encoded = translated.compactMap { $0.jsonString() }
        if !encoded.isEmpty {
            pendingByUID[uid, default: []].append(contentsOf: encoded)
            if !drainScheduled {
                drainScheduled = true
                shouldScheduleDrain = true
            } else {
                shouldScheduleDrain = false
            }
        } else {
            shouldScheduleDrain = false
        }
        stateLock.unlock()

        if shouldScheduleDrain {
            DispatchQueue.main.async { [weak self] in
                self?.drainPendingBatches()
            }
        }
    }

    private func drainPendingBatches() {
        stateLock.lock()
        let batches = pendingByUID
        pendingByUID.removeAll(keepingCapacity: true)
        drainScheduled = false
        stateLock.unlock()

        guard let forward = onForwardBatch else { return }
        for (uid, items) in batches where !items.isEmpty {
            let jsonArray = "[" + items.joined(separator: ",") + "]"
            forward(uid, jsonArray)
        }
    }

    private func translateLocked(type: CGEventType, event: CGEvent, uid: uid_t) -> [ForeignInputEvent] {
        let loc = event.location
        switch type {
        case .leftMouseDown:
            return [translator.translateMouse(uid: uid, action: .leftDown, x: loc.x, y: loc.y)]
        case .leftMouseUp:
            return [translator.translateMouse(uid: uid, action: .leftUp, x: loc.x, y: loc.y)]
        case .leftMouseDragged:
            return [translator.translateMouse(uid: uid, action: .leftDragged, x: loc.x, y: loc.y)]
        case .rightMouseDown:
            return [translator.translateMouse(uid: uid, action: .rightDown, x: loc.x, y: loc.y)]
        case .rightMouseUp:
            return [translator.translateMouse(uid: uid, action: .rightUp, x: loc.x, y: loc.y)]
        case .rightMouseDragged:
            return [translator.translateMouse(uid: uid, action: .rightDragged, x: loc.x, y: loc.y)]
        case .otherMouseDown:
            return [translator.translateMouse(uid: uid, action: .otherDown, x: loc.x, y: loc.y)]
        case .otherMouseUp:
            return [translator.translateMouse(uid: uid, action: .otherUp, x: loc.x, y: loc.y)]
        case .otherMouseDragged:
            return [translator.translateMouse(uid: uid, action: .otherDragged, x: loc.x, y: loc.y)]
        case .mouseMoved:
            return [translator.translateMouse(uid: uid, action: .moved, x: loc.x, y: loc.y)]
        case .keyDown:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateKey(uid: uid, keyCode: keyCode, down: true, flagsRaw: event.flags.rawValue).map { [$0] } ?? []
        case .keyUp:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateKey(uid: uid, keyCode: keyCode, down: false, flagsRaw: event.flags.rawValue).map { [$0] } ?? []
        case .flagsChanged:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateFlagsChanged(uid: uid, keyCode: keyCode, flagsRaw: event.flags.rawValue)
        case .scrollWheel:
            let dx = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)
            let dy = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)
            return [translator.translateScroll(x: loc.x, y: loc.y, dx: dx, dy: dy)]
        default:
            return []
        }
    }

    func stop() {
        setFocusedViewerUID(nil)
        stateLock.lock()
        let releases = translator.drainAllReleaseEvents()
        pendingByUID.removeAll()
        drainScheduled = false
        let activeTap = tap
        let source = runLoopSource
        let runLoop = tapRunLoop
        tap = nil
        runLoopSource = nil
        tapRunLoop = nil
        tapThread = nil
        stateLock.unlock()

        flushReleaseEvents(releases)
        if let activeTap {
            CGEvent.tapEnable(tap: activeTap, enable: false)
            CFMachPortInvalidate(activeTap)
        }
        if let runLoop {
            if let source {
                CFRunLoopRemoveSource(runLoop, source, .commonModes)
            }
            CFRunLoopStop(runLoop)
        }
    }
}
#endif

final class Relay {
    private let queue = DispatchQueue(label: "rmacdp.relay")
    private let listener: NWListener
    private var disconnectors: [UUID: () -> Void] = [:]

    init(port: NWEndpoint.Port = .any) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port)
        listener = try NWListener(using: parameters)
    }

    func start(onReady: @escaping (NWEndpoint.Port) -> Void,
               onError: @escaping (NWError) -> Void,
               onConnectionsChanged: @escaping (Int) -> Void = { _ in }) {
        listener.newConnectionHandler = { [weak self] viewer in
            guard let self else {
                viewer.cancel()
                return
            }
            let host = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
            let id = UUID()
            let close: () -> Void = { [weak self] in
                guard let self, self.disconnectors.removeValue(forKey: id) != nil else { return }
                viewer.cancel()
                host.cancel()
                onConnectionsChanged(self.disconnectors.count)
            }
            disconnectors[id] = close
            onConnectionsChanged(disconnectors.count)
            viewer.start(queue: queue)
            host.start(queue: queue)
            Self.forward(viewer, to: host, onClose: close)
            Self.forward(host, to: viewer, onClose: close)
        }
        listener.stateUpdateHandler = { [weak listener] state in
            switch state {
            case .ready:
                if let port = listener?.port { onReady(port) }
            case .failed(let error):
                onError(error)
            default:
                break
            }
        }
        listener.start(queue: queue)
    }

    func disconnectViewers() {
        queue.async {
            let closeAll = Array(self.disconnectors.values)
            for close in closeAll { close() }
        }
    }

    private static func forward(_ source: NWConnection, to destination: NWConnection,
                                onClose: @escaping () -> Void) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, ended, error in
            if error != nil {
                onClose()
                return
            }

            destination.send(content: data, isComplete: ended, completion: .contentProcessed { error in
                if error != nil || ended {
                    onClose()
                } else {
                    forward(source, to: destination, onClose: onClose)
                }
            })
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSComboBoxDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 520, height: 330),
        styleMask: [.titled, .closable, .miniaturizable],
        backing: .buffered,
        defer: false
    )
    private var desktopViewers: [uid_t: DesktopViewer] = [:]
    private var launchAccount: String? = {
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard arguments.count == 2, arguments[0] == "--connect" else { return nil }
        return arguments[1]
    }()
    private let account = NSComboBox()
#if RMACDP_EXPERIMENTAL
    private let passwordField: NSSecureTextField = {
        let field = NSSecureTextField()
        field.placeholderString = "Account password (auto-saved)"
        field.setAccessibilityLabel("Account password")
        return field
    }()
    private let visiblePasswordField: NSTextField = {
        let field = NSTextField()
        field.placeholderString = "Account password (auto-saved)"
        field.setAccessibilityLabel("Account password")
        field.isHidden = true
        return field
    }()
    private lazy var togglePasswordViewButton: NSButton = {
        let btn = NSButton(title: "", target: self, action: #selector(togglePasswordVisibility))
        btn.bezelStyle = .rounded
        btn.controlSize = .small
        btn.image = NSImage(systemSymbolName: "eye", accessibilityDescription: "Show password")
        btn.toolTip = "Show or hide password"
        return btn
    }()
    private lazy var togglePasswordLockButton: NSButton = {
        let btn = NSButton(title: "", target: self, action: #selector(togglePasswordLock))
        btn.bezelStyle = .rounded
        btn.controlSize = .small
        btn.image = NSImage(systemSymbolName: "lock.open", accessibilityDescription: "Lock password")
        btn.toolTip = "Lock or unlock password field"
        return btn
    }()
    private var passwordVisible = false
    private var passwordLocked = false
    private lazy var launcherTabs: NSSegmentedControl = {
        let seg = NSSegmentedControl(labels: ["Connect", "Settings"], trackingMode: .selectOne, target: self, action: #selector(launcherTabChanged))
        seg.selectedSegment = 0
        seg.segmentStyle = .rounded
        seg.setWidth(120, forSegment: 0)
        seg.setWidth(120, forSegment: 1)
        return seg
    }()
    private var connectTabStack: NSStackView?
    private var settingsTabStack: NSStackView?
    private lazy var forwardShortcutsBox = NSButton(
        checkboxWithTitle: "Forward system shortcuts in viewer (F1–F12, ⌘Tab, ⌥Tab, ⌃Tab…)",
        target: self, action: #selector(updateLaunchOptions)
    )
    private lazy var preferThousandsBox = NSButton(
        checkboxWithTitle: "Prefer 16-bit color at all resolutions",
        target: self, action: #selector(updateLaunchOptions)
    )
    private lazy var autoSyncClipboardBox = NSButton(
        checkboxWithTitle: "Auto-sync Mac clipboard when focusing viewer",
        target: self, action: #selector(updateLaunchOptions)
    )
#endif
    private let connectionStatus = NSTextField(labelWithString: "Starting local relay…")
    private lazy var reconnect = NSButton(title: "Reconnect", target: self, action: #selector(reconnectViewer))
    private lazy var disconnect = NSButton(title: "Disconnect Viewers", target: self, action: #selector(disconnectViewer))
    private var activeConnections = 0
    private var openingViewer = false
    private var preparingViewer: DesktopViewer?
#if RMACDP_EXPERIMENTAL
    private let sessionProgress = SessionProgressView()
    private var connectionTicket = UUID()
    private var connectingUID: uid_t?
    private func connecting(_ userID: uid_t, _ name: String, _ detail: String) {
        connectingUID = userID
        window.makeFirstResponder(nil)
        guard let parent = window.contentView else { return }
        sessionProgress.show(in: parent, title: "Connecting · \(name)", message: detail,
                             buttonTitle: "Cancel") { [weak self] in
            guard let self, self.connectingUID == userID else { return }
            self.connectionTicket = UUID()
            let pending = self.probe
            self.probe = nil
            pending?.cancel()
            self.stopViewer(for: userID)
            self.endConnecting()
            self.status.stringValue = "Connection cancelled."
        }
    }

    private func endConnecting() {
        preparingViewer?.stop()
        preparingViewer = nil
        connectingUID = nil
        openingViewer = false
        sessionProgress.hide()
        updateConnectButton()
    }

#endif
    private var lastAccount: String?
    private let connect = NSButton()
#if RMACDP_EXPERIMENTAL
    private final class StatusBannerLabel: NSTextField {
        override var stringValue: String {
            didSet { applySeverityColor() }
        }

        private func applySeverityColor() {
            let lower = stringValue.lowercased()
            if lower.contains("couldn’t") || lower.contains("couldn't") || lower.contains("could not")
                || lower.contains("failed") || lower.contains("refused") || lower.contains("already signed in")
                || lower.contains("unavailable") || lower.contains("critical") || lower.contains("did not answer")
                || lower.contains("not allow") || lower.contains("denied") {
                textColor = .systemRed
            } else if lower.contains("grant ") || lower.contains("enable ") || lower.contains("approve ")
                || lower.contains("run:") || lower.contains("missing") {
                textColor = .systemOrange
            } else if lower.contains("ready to connect") || lower.contains("is active")
                || lower.contains("still running") || lower.contains("is installed") {
                textColor = .systemGreen
            } else {
                textColor = .secondaryLabelColor
            }
        }
    }

    private let status = StatusBannerLabel(wrappingLabelWithString: "Keep macRDP open while viewing the second desktop.")
#else
    private let status = NSTextField(wrappingLabelWithString: "Keep macRDP open while viewing the second desktop.")
#endif
    private lazy var keepAwake = NSButton(checkboxWithTitle: "Prevent idle sleep while macRDP is open",
                                          target: self, action: #selector(updateLaunchOptions))
    private lazy var minimizeLauncher = NSButton(checkboxWithTitle: "Minimize macRDP after opening the viewer",
                                                 target: self, action: #selector(updateLaunchOptions))
#if RMACDP_EXPERIMENTAL
    private lazy var closeAppsOnClose = NSButton(checkboxWithTitle: "Close the account’s apps when I close its viewer",
                                                 target: self, action: #selector(updateLaunchOptions))
#endif
#if RMACDP_EXPERIMENTAL
    private let inputShield = ForeignInputShield()
    private var viewerKeyMonitor: Any?
#endif
    private var sleepActivity: NSObjectProtocol?
    private var relay: Relay?
    private var port: NWEndpoint.Port?
    private var probe: NWConnection?
    private var consoleDisplayMonitor: Timer?
#if RMACDP_EXPERIMENTAL
    private var viewedSessionMonitor: Timer?
#endif
    private var memoryPressureMonitor: DispatchSourceMemoryPressure?
    private var builtInDisplayGuard = BuiltInDisplayGuard()

#if RMACDP_EXPERIMENTAL
    /// Resolution menu choices for the virtual display. DesktopViewer receives
    /// them as "WIDTHxHEIGHT@1".
    private static let experimentalResolutionChoices = ["1280x720", "1366x768", "1600x900", "1920x1080"]
    private static let defaultExperimentalResolution = "1920x1080"
    private static let fixedWarningText = "Warning: a fixed remote resolution is experimental. macOS can black out your physical display while the viewer is active, leaving you with no visible screen. Make sure you can recover another way (another Mac, SSH, or a forced restart) before you connect."

    // Experimental virtual-display control. Its state is deliberately not
    // persisted, so every launch starts at the default size.
    private lazy var experimentalResolutionPicker: NSPopUpButton = {
        let picker = NSPopUpButton(frame: .zero, pullsDown: false)
        picker.addItems(withTitles: Self.experimentalResolutionChoices)
        picker.selectItem(withTitle: Self.defaultExperimentalResolution)
        picker.setAccessibilityLabel("Virtual display resolution")
        return picker
    }()
    private lazy var experimentalWarning: NSTextField = {
        let warning = NSTextField(wrappingLabelWithString: Self.fixedWarningText)
        warning.textColor = .systemOrange
        warning.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        return warning
    }()
    private var launcherContent: NSStackView?
    private var sharingReady: Bool?
    private lazy var setupAction = NSButton(title: "Set Up", target: self, action: #selector(continueSetup))
    private let setupHint = NSTextField(wrappingLabelWithString: "")
    private var nextSetupStep: SetupStep = .checking

    // BEGIN guided-setup
    enum SetupStep: Equatable {
        case runtime, accessibility, restart, checking, sharing, account, agent, ready
        static func next(runtime: Bool, trusted: Bool, shield: Bool, sharing: Bool?,
                         validAccount: Bool, needsAgent: Bool) -> Self {
            if !runtime { return .runtime }
            if !trusted { return .accessibility }
            if !shield { return .restart }
            guard let sharing else { return .checking }
            if !sharing { return .sharing }
            if !validAccount { return .account }
            return needsAgent ? .agent : .ready
        }
    }
    // END guided-setup

    private func updateSetupGuide(_ agent: AgentSetup) {
        let step = SetupStep.next(runtime: runtimePill.isHidden, trusted: AXIsProcessTrusted(),
            shield: inputShield.isActive, sharing: sharingReady, validAccount: agent != .invalid,
            needsAgent: agent != .ready)
        nextSetupStep = step
        let copy: (String, String)
        switch step {
        case .runtime: copy = ("Check Files", "The viewer needs its bundled runtime and display files.")
        case .accessibility: copy = ("Grant Access", "Allow macRDP in Accessibility to keep remote input separate.")
        case .restart: copy = ("Relaunch", "Restart macRDP to activate the input shield.")
        case .checking: copy = ("", "Checking Screen Sharing…")
        case .sharing: copy = ("Open Sharing", "Turn on Screen Sharing and allow the second account.")
        case .account: copy = ("Select Account", "Choose a different standard macOS account for the second desktop.")
        case .agent: copy = (agent.title, agent.help)
        case .ready: copy = ("", "Open a second macOS desktop in the background.")
        }
        setupHint.stringValue = copy.1
        setupAction.title = copy.0
        setupAction.toolTip = copy.1
        setupAction.isHidden = copy.0.isEmpty
        setupAction.isEnabled = installingAgentFor == nil && desktopViewers.isEmpty &&
            probe == nil && !openingViewer
    }

    @objc private func continueSetup() {
        let selected = nextSetupStep
        refreshAgentSetup()
        guard selected == nextSetupStep, setupAction.isEnabled else { return }
        switch selected {
        case .accessibility: requestAccessibilityPermission()
        case .restart: relaunchApp()
        case .sharing: openScreenSharingSettings()
        case .account:
            launcherTabs.selectedSegment = 0
            launcherTabChanged()
            window.makeFirstResponder(account)
            account.selectText(nil)
        case .agent: showAgentSetup()
        case .runtime: showRuntimeHint()
        case .checking, .ready: break
        }
    }

    private lazy var screenSharingPill = makeSetupPill(title: "Screen Sharing", action: #selector(openScreenSharingSettings))
    private lazy var accessibilityPill = makeSetupPill(title: "Accessibility", action: #selector(requestAccessibilityPermission))
    private lazy var agentPill = makeSetupPill(title: "Background Agent", action: #selector(showAgentSetup))
    private lazy var runtimePill = makeSetupPill(title: "Node.js", action: #selector(showRuntimeHint))
    private lazy var relaunchPill: NSButton = {
        let button = makeSetupPill(title: "Relaunch", action: #selector(relaunchApp))
        button.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: "Relaunch")
        button.contentTintColor = .systemBlue
        button.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.14).cgColor
        button.toolTip = "Relaunch macRDP to pick up new Accessibility permissions."
        return button
    }()
    private var screenSharingProbe: NWConnection?
    private lazy var shieldBadge: NSButton = {
        let badge = NSButton(title: "Shield Off", target: nil, action: nil)
        badge.isBordered = false
        badge.isEnabled = false
        badge.controlSize = .small
        badge.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        badge.imagePosition = .imageLeading
        return badge
    }()
    private lazy var busySpinner: NSProgressIndicator = {
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        return spinner
    }()
    /// The displays each open viewer asked for. Empty when it attached to a
    /// signed-in account without asking for a size.
    private var viewerDisplayConfigurations: [uid_t: [String]] = [:]
    /// Accounts that have their own private display, viewed or not, with what the
    /// helper that keeps it needs to join.
    private struct KeepRequest { var username: String, password: String, displays: String, attempts = 0
        var started = Date.distantPast, displaySeen = Date() }
    private var keepRequests: [uid_t: KeepRequest] = [:]
    private var keeperProcesses: [uid_t: Process] = [:]
    private var keeperMonitor: Timer?
    /// Display request captured when a probe starts, so the guard that
    /// authorized it and the viewer that loads use the same configuration even
    /// if the pickers change while the probe is in flight.
    private var pendingDisplayConfiguration: [String] = []
#endif

    private var appearanceObservation: NSKeyValueObservation?
    private let launcherIcon = NSImageView()

    private func updateAppIcon(for appearance: NSAppearance) {
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let name = dark ? "RmacDPDark" : "RmacDPLight"
        guard let url = Bundle.main.url(forResource: name, withExtension: "icns"),
              let image = NSImage(contentsOf: url) else { return }
        NSApp.applicationIconImage = image
        launcherIcon.image = image
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        appearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.initial, .new]) {
            [weak self] app, _ in
            self?.updateAppIcon(for: app.effectiveAppearance)
        }
        window.title = "macRDP"
        window.isReleasedWhenClosed = false
        if !isOffConsole {
#if RMACDP_EXPERIMENTAL
            window.setContentSize(NSSize(width: 540, height: 520))
#else
            window.setContentSize(NSSize(width: 520, height: 330))
#endif
        }

#if RMACDP_EXPERIMENTAL
        let title = NSTextField(labelWithString: "macRDP")
        title.font = .systemFont(ofSize: 20, weight: .bold)
        setupHint.stringValue = "Checking this Mac…"
        let instructions = setupHint
        instructions.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        instructions.textColor = .secondaryLabelColor
#else
        let title = NSTextField(labelWithString: "Open a second desktop")
        title.font = .systemFont(ofSize: 23, weight: .semibold)
        let instructions = NSTextField(wrappingLabelWithString:
            "Create a standard macOS account and allow it in System Settings → General → Sharing → Screen Sharing.")
        instructions.textColor = .secondaryLabelColor
#endif

#if RMACDP_EXPERIMENTAL
        let label = NSTextField(labelWithString: "Account")
        label.alignment = .right
        label.widthAnchor.constraint(equalToConstant: 76).isActive = true
#else
        let label = NSTextField(labelWithString: "Account short name")
#endif
#if RMACDP_EXPERIMENTAL
        account.placeholderString = "Choose an account or type its short name"
#else
        account.placeholderString = "e.g. macro-user"
#endif
        lastAccount = UserDefaults.standard.string(forKey: "account")
        updateRecentAccounts()
        account.stringValue = launchAccount ?? lastAccount ?? ""
        account.completes = true
        account.delegate = self
        account.setAccessibilityLabel(label.stringValue)

        connect.title = "Connect"
        connect.bezelStyle = .rounded
        connect.keyEquivalent = "\r"
        connect.target = self
        connect.action = #selector(connectViewer)
        connect.isEnabled = false
#if RMACDP_EXPERIMENTAL
        connect.bezelColor = .systemBlue
        disconnect.bezelColor = .systemRed
#endif

        status.textColor = .secondaryLabelColor
        reconnect.isEnabled = false
        connectionStatus.textColor = .secondaryLabelColor
        connectionStatus.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        disconnect.isEnabled = false
#if RMACDP_EXPERIMENTAL
        let viewerSpacer = NSView()
        viewerSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let viewerRow = NSStackView(views: [connectionStatus, viewerSpacer, disconnect])
        viewerRow.spacing = 10
        viewerRow.alignment = .centerY
        let form = NSStackView(views: [label, account])
        form.spacing = 8
        form.alignment = .centerY
#else
        let viewerRow = NSStackView(views: [connectionStatus, disconnect])
        viewerRow.spacing = 12
        let form = NSStackView(views: [label, account, connect, reconnect])
        form.spacing = 8
#endif
        account.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let defaults = UserDefaults.standard
        keepAwake.state = defaults.bool(forKey: "keepAwake") ? .on : .off
        minimizeLauncher.state = defaults.bool(forKey: "minimizeLauncher") ? .on : .off
#if RMACDP_EXPERIMENTAL
        closeAppsOnClose.state = defaults.bool(forKey: "closeAppsOnClose") ? .on : .off
        forwardShortcutsBox.state = (defaults.object(forKey: "forwardSystemShortcuts") as? Bool ?? true) ? .on : .off
        preferThousandsBox.state = defaults.bool(forKey: "preferThousands") ? .on : .off
        autoSyncClipboardBox.state = (defaults.object(forKey: "autoSyncClipboard") as? Bool ?? false) ? .on : .off
        inputShield.onForwardBatch = { [weak self] userID, jsonArrayPayload in
            self?.desktopViewers[userID]?.forwardForeignInputBatch(jsonArrayPayload)
        }
        inputShield.onPasteShortcut = { [weak self] userID in
            guard let viewer = self?.desktopViewers[userID], viewer.acceptsViewerShortcuts else { return }
            viewer.pasteClipboardToRemote()
        }
        // The event tap consumes system shortcuts before AppKit. Events sent
        // directly to our window can bypass that tap, so handle those here.
        viewerKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { [weak self] event in
            guard let self, let keyWindow = NSApp.keyWindow,
                  event.window == nil || event.window === keyWindow,
                  let uid = self.desktopViewers.first(where: { $0.value.acceptsViewerShortcuts })?.key,
                  let cg = event.cgEvent else { return event }
            self.inputShield.setFocusedViewerUID(uid)
            return self.inputShield.handleFocusedViewerShortcut(type: cg.type, event: cg) ? nil : event
        }
#endif
        updateLaunchOptions()

        var launcherViews: [NSView] = [title, instructions, form, viewerRow, keepAwake, minimizeLauncher]
#if RMACDP_EXPERIMENTAL
        let heroHeader = makeExperimentalHeroHeader(title: title, instructions: instructions)
        let setupSpacer = NSView()
        setupSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let setupRow = NSStackView(views: [screenSharingPill, accessibilityPill, agentPill, runtimePill, setupSpacer, relaunchPill])
        setupRow.orientation = .horizontal
        setupRow.alignment = .centerY
        setupRow.spacing = 6

        let tabContainer = NSView()
        launcherTabs.translatesAutoresizingMaskIntoConstraints = false
        tabContainer.addSubview(launcherTabs)
        NSLayoutConstraint.activate([
            launcherTabs.centerXAnchor.constraint(equalTo: tabContainer.centerXAnchor),
            launcherTabs.topAnchor.constraint(equalTo: tabContainer.topAnchor),
            launcherTabs.bottomAnchor.constraint(equalTo: tabContainer.bottomAnchor),
        ])

        let passLabel = NSTextField(labelWithString: "Password")
        passLabel.alignment = .right
        passLabel.widthAnchor.constraint(equalToConstant: 76).isActive = true
        passwordField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        visiblePasswordField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        passwordField.delegate = self
        visiblePasswordField.delegate = self
        let passwordContainer = NSView()
        passwordContainer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        passwordField.translatesAutoresizingMaskIntoConstraints = false
        visiblePasswordField.translatesAutoresizingMaskIntoConstraints = false
        passwordContainer.addSubview(passwordField)
        passwordContainer.addSubview(visiblePasswordField)
        NSLayoutConstraint.activate([
            passwordField.topAnchor.constraint(equalTo: passwordContainer.topAnchor),
            passwordField.bottomAnchor.constraint(equalTo: passwordContainer.bottomAnchor),
            passwordField.leadingAnchor.constraint(equalTo: passwordContainer.leadingAnchor),
            passwordField.trailingAnchor.constraint(equalTo: passwordContainer.trailingAnchor),
            visiblePasswordField.topAnchor.constraint(equalTo: passwordContainer.topAnchor),
            visiblePasswordField.bottomAnchor.constraint(equalTo: passwordContainer.bottomAnchor),
            visiblePasswordField.leadingAnchor.constraint(equalTo: passwordContainer.leadingAnchor),
            visiblePasswordField.trailingAnchor.constraint(equalTo: passwordContainer.trailingAnchor),
        ])
        let passwordRow = NSStackView(views: [passLabel, passwordContainer, togglePasswordViewButton, togglePasswordLockButton])
        passwordRow.orientation = .horizontal
        passwordRow.alignment = .centerY
        passwordRow.spacing = 6
        passwordLocked = defaults.bool(forKey: "passwordLocked")
        loadSavedPassword(for: account.stringValue)
        updatePasswordControls()

        let actionSpacer = NSView()
        actionSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let actionRow = NSStackView(views: [shieldBadge, busySpinner, actionSpacer, reconnect, connect])
        actionRow.orientation = .horizontal
        actionRow.alignment = .centerY
        actionRow.spacing = 8

        let accountCard = makeTintedCard(views: [form, passwordRow, actionRow], tint: .systemBlue)

        let displayCard = makeTintedCard(
            views: makeExperimentalDisplayViews(),
            tint: .systemIndigo
        )

        let connectStack = NSStackView(views: [accountCard, displayCard, viewerRow])
        connectStack.orientation = .vertical
        connectStack.alignment = .leading
        connectStack.spacing = 12
        connectTabStack = connectStack

        let kbHeading = NSTextField(labelWithString: "Keyboard & Clipboard")
        kbHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        kbHeading.textColor = .systemBlue
        let kbHint = NSTextField(wrappingLabelWithString: "Quit (⌘Q) and Disconnect All (⌘⇧D) always stay local to macRDP.")
        kbHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        kbHint.textColor = .secondaryLabelColor
        let kbCard = makeTintedCard(views: [kbHeading, forwardShortcutsBox, autoSyncClipboardBox, kbHint], tint: .systemBlue)

        let sessionHeading = NSTextField(labelWithString: "Session & Power")
        sessionHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        sessionHeading.textColor = .systemTeal
        let sessionHint = NSTextField(wrappingLabelWithString: "Changes save automatically and apply immediately.")
        sessionHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        sessionHint.textColor = .secondaryLabelColor
        let disconnectHint = NSTextField(wrappingLabelWithString:
            "Closing a viewer hides it. The account stays signed in and its apps keep running. To close its apps too, turn that on above and save your work there first. To sign the account out, restart your Mac. Signing it out any other way can freeze your screen or slow your Mac until you restart.")
        disconnectHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        disconnectHint.textColor = .secondaryLabelColor
        let sessionCard = makeTintedCard(views: [sessionHeading, keepAwake, minimizeLauncher, closeAppsOnClose, disconnectHint, sessionHint], tint: .systemTeal)

        let colorHint = NSTextField(wrappingLabelWithString:
            "Requests compressed pixels for native decoding on the next connection. Gradients may show banding.")
        colorHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        colorHint.textColor = .secondaryLabelColor
        let colorCard = makeTintedCard(views: [preferThousandsBox, colorHint], tint: .systemIndigo)
        let settingsStack = NSStackView(views: [kbCard, sessionCard, colorCard])
        settingsStack.orientation = .vertical
        settingsStack.alignment = .leading
        settingsStack.spacing = 12
        settingsStack.isHidden = true
        settingsTabStack = settingsStack

        let statusDivider = NSBox()
        statusDivider.boxType = .separator
        status.font = .systemFont(ofSize: NSFont.smallSystemFontSize)

        launcherViews = [heroHeader, setupRow, tabContainer, connectStack, settingsStack, statusDivider]
#endif
        let content = NSStackView(views: launcherViews)
        content.addArrangedSubview(status)
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 14
        content.translatesAutoresizingMaskIntoConstraints = false
#if RMACDP_EXPERIMENTAL
        launcherContent = content
#endif
        let view = NSView()
        view.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: view.topAnchor, constant: 18),
            content.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 18),
            content.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -18),
            status.widthAnchor.constraint(equalTo: content.widthAnchor),
            content.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -16),
        ])
#if RMACDP_EXPERIMENTAL
        heroHeader.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        setupRow.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        tabContainer.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        connectStack.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        settingsStack.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        statusDivider.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        accountCard.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        form.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        passwordRow.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        actionRow.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        colorCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        kbCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        sessionCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        viewerRow.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        displayCard.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        experimentalWarning.widthAnchor.constraint(lessThanOrEqualTo: displayCard.widthAnchor, constant: -24).isActive = true
#else
        form.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        instructions.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
#endif
        window.contentView = view
        window.isMovableByWindowBackground = true
        window.layoutIfNeeded()
#if RMACDP_EXPERIMENTAL
        fitExperimentalWindowHeight()
        refreshSetupStatus()
        prewarmAccountCheckIfNeeded()
#endif
        if let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let size = window.frame.size
            let x = visible.midX - size.width / 2
            let y = visible.midY - size.height / 2
            window.setFrameOrigin(NSPoint(
                x: max(visible.minX, min(x, visible.maxX - size.width)),
                y: max(visible.minY, min(y, visible.maxY - size.height))
            ))
        } else {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(account)
        updateConnectButton()
        NSApp.activate(ignoringOtherApps: true)
        monitorMemoryPressure()
#if RMACDP_EXPERIMENTAL
        // The viewer's own relay talks to Screen Sharing directly.
        port = 5900
        updateConnectButton()
        updateConnectionStatus()
        if let name = launchAccount {
            launchAccount = nil
            DispatchQueue.main.async { self.openViewer(username: name) }
        }
#else
        startRelay(preferredPort: 15900)
#endif
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

#if RMACDP_EXPERIMENTAL
    private func updateShieldBadge() {
        let active = inputShield.isActive
        shieldBadge.title = active ? "Shield On" : "Shield Required"
        let symbol = active ? "shield.fill" : "shield.slash.fill"
        shieldBadge.image = NSImage(systemSymbolName: symbol, accessibilityDescription: shieldBadge.title)
        shieldBadge.contentTintColor = active ? .systemGreen : .systemRed
    }

    private func makeExperimentalHeroHeader(title: NSTextField, instructions: NSTextField) -> NSStackView {
        launcherIcon.imageScaling = .scaleProportionallyUpOrDown
        launcherIcon.translatesAutoresizingMaskIntoConstraints = false
        launcherIcon.setAccessibilityElement(false)
        NSLayoutConstraint.activate([
            launcherIcon.widthAnchor.constraint(equalToConstant: 48),
            launcherIcon.heightAnchor.constraint(equalToConstant: 48),
        ])

        title.textColor = .labelColor
        let textCol = NSStackView(views: [title, instructions])
        textCol.orientation = .vertical
        textCol.alignment = .leading
        textCol.spacing = 4
        textCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        instructions.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        setupAction.setContentCompressionResistancePriority(.required, for: .horizontal)
        let header = NSStackView(views: [launcherIcon, textCol, setupAction])
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 12
        instructions.widthAnchor.constraint(equalTo: textCol.widthAnchor).isActive = true
        return header
    }

    private func makeTintedCard(views: [NSView], tint: NSColor) -> NSView {
        let card = NSView()
        card.wantsLayer = true
        card.layer?.cornerRadius = 10
        card.layer?.backgroundColor = tint.withAlphaComponent(0.07).cgColor
        card.layer?.borderColor = tint.withAlphaComponent(0.24).cgColor
        card.layer?.borderWidth = 1

        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
        ])
        return card
    }

    @objc func centerLauncherWindow() {
        window.layoutIfNeeded()
        if let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let size = window.frame.size
            let x = visible.midX - size.width / 2
            let y = visible.midY - size.height / 2
            window.setFrameOrigin(NSPoint(
                x: max(visible.minX, min(x, visible.maxX - size.width)),
                y: max(visible.minY, min(y, visible.maxY - size.height))
            ))
        } else {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
    }

    func applicationDidResignActive(_ notification: Notification) {
        inputShield.setFocusedViewerUID(nil)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        inputShield.setFocusedViewerUID(desktopViewers.first(where: { $0.value.acceptsViewerShortcuts })?.key)
        if !inputShield.isActive {
            if inputShield.start(promptForAccessibility: false) {
                status.stringValue = "Macro input shield is active. Ready to connect."
            }
        }
        updateShieldBadge()
        refreshSetupStatus()
        updateConnectButton()
#if RMACDP_EXPERIMENTAL
        prewarmAccountCheckIfNeeded()
#endif
    }

    private func makeSetupPill(title: String, action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.bezelStyle = .inline
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        button.imagePosition = .imageLeading
        button.wantsLayer = true
        button.layer?.cornerRadius = 6
        return button
    }

    private func styleSetupPill(_ pill: NSButton, title: String, ok: Bool, hint: String) {
        pill.title = title
        let symbol = ok ? "checkmark.circle.fill" : "exclamationmark.circle.fill"
        pill.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        let color: NSColor = ok ? .systemGreen : .systemOrange
        pill.contentTintColor = color
        pill.layer?.backgroundColor = color.withAlphaComponent(0.14).cgColor
        pill.toolTip = hint
    }

    private func refreshSetupStatus() {
        let axTrusted = AXIsProcessTrusted()
        styleSetupPill(
            accessibilityPill,
            title: axTrusted ? "Accessibility" : "Grant Accessibility",
            ok: axTrusted,
            hint: axTrusted
                ? "Accessibility is enabled for macRDP."
                : "Click to open the Accessibility permission prompt."
        )

        let hasNode = DesktopViewer.findNodeExecutable() != nil
        let hasNoVNC = Bundle.main.url(forResource: "ard", withExtension: "html", subdirectory: "noVNC-ARD") != nil
        let runtimeOK = hasNode && hasNoVNC
        runtimePill.isHidden = runtimeOK
        if !runtimeOK {
            let missing = !hasNode ? "Install Node.js" : "Rebuild App (noVNC)"
            styleSetupPill(
                runtimePill,
                title: missing,
                ok: false,
                hint: !hasNode
                    ? "Reinstall macRDP to restore the bundled runtime."
                    : "Bundled noVNC-ARD resources are missing; rebuild the app."
            )
        }

        refreshAgentSetup()
        screenSharingProbe?.cancel()
        let probe = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
        screenSharingProbe = probe
        probe.stateUpdateHandler = { [weak self, weak probe] state in
            switch state {
            case .ready:
                probe?.cancel()
                DispatchQueue.main.async {
                    guard let self, self.screenSharingProbe === probe else { return }
                    self.screenSharingProbe = nil
                    self.sharingReady = true
                    self.refreshAgentSetup()
                    self.styleSetupPill(
                        self.screenSharingPill,
                        title: "Screen Sharing",
                        ok: true,
                        hint: "macOS Screen Sharing is listening on port 5900."
                    )
                }
            case .failed, .waiting:
                probe?.cancel()
                DispatchQueue.main.async {
                    guard let self, self.screenSharingProbe === probe else { return }
                    self.screenSharingProbe = nil
                    self.sharingReady = false
                    self.refreshAgentSetup()
                    self.styleSetupPill(
                        self.screenSharingPill,
                        title: "Enable Screen Sharing",
                        ok: false,
                        hint: "Click to open System Settings → Sharing → Screen Sharing."
                    )
                }
            default:
                break
            }
        }
        probe.start(queue: DispatchQueue.global(qos: .utility))
    }

    @objc private func openScreenSharingSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.Sharing-Settings.extension") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func requestAccessibilityPermission() {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(opts)
        if !trusted,
           let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        refreshSetupStatus()
    }

    private var installingAgentFor: String?

    private func refreshAgentSetup() {
        let state = AgentSetup.inspect(username)
        updateSetupGuide(state)
        styleSetupPill(agentPill, title: installingAgentFor != nil ? "Installing…" : state.title,
                       ok: state == .ready, hint: state.help)
        agentPill.isEnabled = installingAgentFor == nil
    }

    @objc private func showAgentSetup() {
        let target = username
        let state = AgentSetup.inspect(target)
        refreshAgentSetup()
        guard state != .invalid, installingAgentFor == nil else {
            status.stringValue = state.help
            if state == .invalid {
                window.makeFirstResponder(account)
                account.selectText(nil)
            }
            return
        }
        let alert = NSAlert()
        alert.messageText = "Background agent for \(target)"
        alert.informativeText = state.help
        let ready = state == .ready
        if !ready {
            alert.informativeText += "\n\nSetup adds the agent to \(target)’s login items. It starts the next time \(target) signs in, and it never signs anyone out. If \(target) is signed in now, restart your Mac and run this before you connect."
        }
        alert.addButton(withTitle: ready ? "Done" : state.title)
        alert.addButton(withTitle: ready ? "Repair Agent" : "Cancel")
        let action = alert.runModal()
        guard action == (ready ? .alertSecondButtonReturn : .alertFirstButtonReturn),
              username == target, AgentSetup.inspect(target) != .invalid else { return }
        guard let command = AgentSetup.arguments(bundle: Bundle.main.bundleURL, target: target,
                                                 invoker: NSUserName()) else {
            status.stringValue = "Setup files are missing. Open a complete macRDP build."
            return
        }
        installingAgentFor = target
        refreshAgentSetup()
        status.stringValue = "Waiting for administrator approval to set up the agent for \(target)…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            task.arguments = command
            task.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            task.standardError = errors
            let message: String
            do {
                try task.run()
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                task.waitUntilExit()
                let detail = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                if task.terminationStatus == 0 {
                    message = "The agent is installed. It starts the next time \(target) signs in."
                } else if detail.contains("(-128)") {
                    message = "Agent setup cancelled."
                } else {
                    message = "Agent setup failed. " + String(detail.prefix(220))
                }
            } catch {
                message = "Couldn’t start agent setup. " + error.localizedDescription
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.installingAgentFor = nil
                self.refreshAgentSetup()
                self.status.stringValue = message
            }
        }
    }

    @objc private func showRuntimeHint() {
        let hasNode = DesktopViewer.findNodeExecutable() != nil
        if !hasNode {
            status.stringValue = "The viewer runtime is missing. Reinstall the complete macRDP app."
        } else {
            status.stringValue = "Bundled noVNC-ARD viewer files are missing. Rebuild macRDP."
        }
    }

    @objc private func relaunchApp() {
        let bundlePath = Bundle.main.bundlePath
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", "sleep 0.35 && /usr/bin/open -n \"$1\"", "_", bundlePath]
        try? task.run()
        NSApp.terminate(nil)
    }

    private static var savedPasswordsURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        // Preserve the existing on-disk location across the rename.
        return base.appendingPathComponent("RmacDP Experimental", isDirectory: true)
            .appendingPathComponent("passwords.json")
    }

    // BEGIN password-vault
    /// Encrypts saved account passwords at rest with AES-256-GCM using a key
    /// derived via HKDF-SHA256 from this Mac's hardware UUID, the current user's
    /// UID, and a random per-write salt embedded in the file header.
    enum PasswordVault {
        private static let magic = Data("RMACDP-ENC-V1\n".utf8)
        private static let saltLength = 32
        private static let info = Data("local.rmacdp.password-store.v1".utf8)

        static func machineUUID() -> String {
            let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
            guard service != 0 else { return "" }
            defer { IOObjectRelease(service) }
            guard let prop = IORegistryEntryCreateCFProperty(
                service, kIOPlatformUUIDKey as CFString, kCFAllocatorDefault, 0
            )?.takeRetainedValue() as? String else {
                return ""
            }
            return prop
        }

        static func deriveKey(machineID: String, uid: uid_t, salt: Data) -> SymmetricKey {
            let ikm = SymmetricKey(data: Data("\(machineID):\(uid):rmacdp".utf8))
            return HKDF<SHA256>.deriveKey(
                inputKeyMaterial: ikm,
                salt: salt,
                info: info,
                outputByteCount: 32
            )
        }

        static func seal(_ dict: [String: String], machineID: String = machineUUID(), uid: uid_t = getuid()) -> Data? {
            guard !machineID.isEmpty,
                  let plaintext = try? JSONEncoder().encode(dict) else { return nil }
            var saltBytes = [UInt8](repeating: 0, count: saltLength)
            guard SecRandomCopyBytes(kSecRandomDefault, saltBytes.count, &saltBytes) == errSecSuccess else {
                return nil
            }
            let salt = Data(saltBytes)
            let key = deriveKey(machineID: machineID, uid: uid, salt: salt)
            guard let box = try? AES.GCM.seal(plaintext, using: key),
                  let combined = box.combined else { return nil }
            var out = Data()
            out.append(magic)
            out.append(salt)
            out.append(combined)
            return out
        }

        /// Decrypts a sealed vault, or falls back to decoding a legacy plaintext
        /// JSON file (returning `migrated = true` so the caller rewrites it encrypted).
        static func open(_ data: Data, machineID: String = machineUUID(), uid: uid_t = getuid()) -> (passwords: [String: String], migrated: Bool)? {
            guard !machineID.isEmpty else { return nil }
            if data.starts(with: magic) {
                let body = data.dropFirst(magic.count)
                guard body.count > saltLength else { return nil }
                let salt = Data(body.prefix(saltLength))
                let combined = Data(body.dropFirst(saltLength))
                let key = deriveKey(machineID: machineID, uid: uid, salt: salt)
                guard let box = try? AES.GCM.SealedBox(combined: combined),
                      let plaintext = try? AES.GCM.open(box, using: key),
                      let dict = try? JSONDecoder().decode([String: String].self, from: plaintext) else {
                    return nil
                }
                return (dict, false)
            }
            if let legacy = try? JSONDecoder().decode([String: String].self, from: data) {
                return (legacy, true)
            }
            return nil
        }
    }
    // END password-vault

    private var currentPassword: String {
        passwordVisible ? visiblePasswordField.stringValue : passwordField.stringValue
    }

    private func setCurrentPassword(_ value: String) {
        passwordField.stringValue = value
        visiblePasswordField.stringValue = value
    }

    private func updatePasswordControls() {
        if passwordLocked { passwordVisible = false }
        passwordField.isHidden = passwordVisible
        visiblePasswordField.isHidden = !passwordVisible
        passwordField.isEditable = !passwordLocked
        passwordField.isEnabled = !passwordLocked
        visiblePasswordField.isEditable = !passwordLocked
        visiblePasswordField.isEnabled = !passwordLocked
        togglePasswordViewButton.isEnabled = !passwordLocked
        togglePasswordViewButton.image = NSImage(
            systemSymbolName: passwordVisible ? "eye.slash" : "eye",
            accessibilityDescription: passwordVisible ? "Hide password" : "Show password"
        )
        togglePasswordLockButton.image = NSImage(
            systemSymbolName: passwordLocked ? "lock.fill" : "lock.open",
            accessibilityDescription: passwordLocked ? "Unlock password" : "Lock password"
        )
        togglePasswordLockButton.contentTintColor = passwordLocked ? .systemOrange : nil
    }

    private func authenticateOwner(reason: String, completion: @escaping (Bool) -> Void) {
        let ctx = LAContext()
        var error: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            DispatchQueue.main.async { completion(false) }
            return
        }
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
            DispatchQueue.main.async { completion(success) }
        }
    }

    @objc private func togglePasswordVisibility() {
        guard !passwordLocked else { return }
        if passwordVisible {
            let val = currentPassword
            passwordVisible = false
            setCurrentPassword(val)
            updatePasswordControls()
            return
        }
        authenticateOwner(reason: "view the saved account password") { [weak self] ok in
            guard let self, ok, !self.passwordLocked else { return }
            let val = self.currentPassword
            self.passwordVisible = true
            self.setCurrentPassword(val)
            self.updatePasswordControls()
        }
    }

    @objc private func togglePasswordLock() {
        if !passwordLocked {
            let val = currentPassword
            passwordLocked = true
            UserDefaults.standard.set(true, forKey: "passwordLocked")
            setCurrentPassword(val)
            if !username.isEmpty && !val.isEmpty {
                savePassword(val, for: username)
            }
            updatePasswordControls()
            return
        }
        authenticateOwner(reason: "unlock the saved account password") { [weak self] ok in
            guard let self, ok else { return }
            let val = self.currentPassword
            self.passwordLocked = false
            UserDefaults.standard.set(false, forKey: "passwordLocked")
            self.setCurrentPassword(val)
            self.updatePasswordControls()
        }
    }

    private enum VaultReadResult {
        case empty
        case loaded([String: String])
        case unreadable
    }

    private func readSavedPasswordsResult() -> VaultReadResult {
        let url = Self.savedPasswordsURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            return .empty
        }
        guard let data = try? Data(contentsOf: url),
              let result = PasswordVault.open(data) else {
            return .unreadable
        }
        if result.migrated {
            writeSavedPasswords(result.passwords)
        }
        return .loaded(result.passwords)
    }

    private func readSavedPasswords() -> [String: String] {
        switch readSavedPasswordsResult() {
        case .loaded(let dict): return dict
        case .empty, .unreadable: return [:]
        }
    }

    private func backupUnreadableVaultIfNeeded() {
        let url = Self.savedPasswordsURL
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        let stamp = Int(Date().timeIntervalSince1970)
        let backup = url.deletingLastPathComponent()
            .appendingPathComponent("passwords.unreadable-\(stamp).bak")
        if (try? FileManager.default.copyItem(at: url, to: backup)) != nil {
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backup.path)
        }
    }

    private func writeSavedPasswords(_ dict: [String: String]) {
        let url = Self.savedPasswordsURL
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard let data = PasswordVault.seal(dict) else { return }
        try? data.write(to: url, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    private func loadSavedPassword(for accountName: String) {
        let trimmed = accountName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            setCurrentPassword("")
            return
        }
        let saved = readSavedPasswords()[trimmed] ?? ""
        setCurrentPassword(saved)
    }

    private func savePassword(_ password: String, for accountName: String) {
        let trimmed = accountName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !password.isEmpty else { return }
        var dict: [String: String]
        switch readSavedPasswordsResult() {
        case .loaded(let existing):
            dict = existing
        case .empty:
            dict = [:]
        case .unreadable:
            backupUnreadableVaultIfNeeded()
            dict = [:]
        }
        dict[trimmed] = password
        writeSavedPasswords(dict)
    }

    private func deletePassword(for accountName: String) {
        let trimmed = accountName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard case .loaded(var dict) = readSavedPasswordsResult() else { return }
        dict.removeValue(forKey: trimmed)
        writeSavedPasswords(dict)
    }

    @objc private func launcherTabChanged() {
        let showSettings = launcherTabs.selectedSegment == 1
        connectTabStack?.isHidden = showSettings
        settingsTabStack?.isHidden = !showSettings
        fitExperimentalWindowHeight()
    }

    private var prewarmAccountTask: Task<Void, Never>?
    private var lastPrewarmAt = Date.distantPast
    private let prewarmCooldown: TimeInterval = 30

    private func prewarmAccountCheckIfNeeded(force: Bool = false) {
        guard desktopViewers.isEmpty, !openingViewer, probe == nil else { return }
        let now = Date()
        guard force || now.timeIntervalSince(lastPrewarmAt) >= prewarmCooldown else { return }
        let name = username
        guard !name.isEmpty,
              name.caseInsensitiveCompare(NSUserName()) != .orderedSame,
              let user = getpwnam(name),
              user.pointee.pw_uid != getuid() else { return }
        lastPrewarmAt = now
        prewarmAccountTask?.cancel()
        let userID = user.pointee.pw_uid
        prewarmAccountTask = Task.detached(priority: .utility) { [weak self] in
            guard let self, !Task.isCancelled else { return }
            _ = await self.displayDecision(username: name, userID: userID)
        }
    }

    private func fitExperimentalWindowHeight() {
        guard !isOffConsole, let content = launcherContent else { return }
        content.layoutSubtreeIfNeeded()
        let fittedHeight = ceil(content.fittingSize.height) + 48
        let targetHeight = max(380, min(fittedHeight, 700))
        let current = window.contentLayoutRect.size
        if abs(current.height - targetHeight) > 1 {
            window.setContentSize(NSSize(width: max(520, current.width), height: targetHeight))
        }
    }
#endif

    func controlTextDidChange(_ notification: Notification) {
#if RMACDP_EXPERIMENTAL
        if let field = notification.object as? NSTextField,
           field === passwordField || field === visiblePasswordField {
            let val = field.stringValue
            if field === passwordField {
                visiblePasswordField.stringValue = val
            } else {
                passwordField.stringValue = val
            }
            if !username.isEmpty {
                if val.isEmpty {
                    deletePassword(for: username)
                } else {
                    savePassword(val, for: username)
                }
            }
            return
        }
#endif
        updateConnectButton()
#if RMACDP_EXPERIMENTAL
        loadSavedPassword(for: username)
        refreshAgentSetup()
#endif
    }

    func comboBoxSelectionDidChange(_ notification: Notification) {
        DispatchQueue.main.async {
            self.updateConnectButton()
#if RMACDP_EXPERIMENTAL
            self.loadSavedPassword(for: self.username)
            self.refreshAgentSetup()
            self.prewarmAccountCheckIfNeeded(force: true)
#endif
        }
    }

    @objc private func updateLaunchOptions() {
        let enabled = keepAwake.state == .on
        UserDefaults.standard.set(enabled, forKey: "keepAwake")
        UserDefaults.standard.set(minimizeLauncher.state == .on, forKey: "minimizeLauncher")
#if RMACDP_EXPERIMENTAL
        UserDefaults.standard.set(closeAppsOnClose.state == .on, forKey: "closeAppsOnClose")
        refreshAgentSetup()
        UserDefaults.standard.set(preferThousandsBox.state == .on, forKey: "preferThousands")
        let forwardShortcuts = forwardShortcutsBox.state == .on
        let autoClipboard = autoSyncClipboardBox.state == .on
        UserDefaults.standard.set(forwardShortcuts, forKey: "forwardSystemShortcuts")
        UserDefaults.standard.set(autoClipboard, forKey: "autoSyncClipboard")
        inputShield.forwardFocusedShortcuts = forwardShortcuts
        for viewer in desktopViewers.values {
            viewer.autoSyncClipboard = autoClipboard
        }
        if !inputShield.isActive && !inputShield.start(promptForAccessibility: true) {
            status.stringValue = "Grant Accessibility to activate the input shield before connecting."
        }
        updateShieldBadge()
        updateConnectButton()
#endif
        if enabled, sleepActivity == nil {
            sleepActivity = ProcessInfo.processInfo.beginActivity(
                options: .idleSystemSleepDisabled, reason: "Keep the remote desktop available"
            )
        } else if !enabled, let sleepActivity {
            ProcessInfo.processInfo.endActivity(sleepActivity)
            self.sleepActivity = nil
        }
    }

#if RMACDP_EXPERIMENTAL
    /// What to hand DesktopViewer: one "WIDTHxHEIGHT@1" entry. The @1 is the
    /// 1x scale the viewer accepts.
    private var experimentalViewerResolutions: [String] {
        let size = experimentalResolutionPicker.titleOfSelectedItem ?? Self.defaultExperimentalResolution
        return ["\(size)@1"]
    }

    private func makeExperimentalDisplayViews() -> [NSView] {
        let heading = NSTextField(labelWithString: "Virtual display (experimental)")
        heading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        heading.textColor = .systemIndigo

        func row(_ title: String, _ control: NSView) -> NSStackView {
            let label = NSTextField(labelWithString: title)
            label.alignment = .right
            label.widthAnchor.constraint(equalToConstant: 76).isActive = true
            let stack = NSStackView(views: [label, control])
            stack.orientation = .horizontal
            stack.alignment = .centerY
            stack.spacing = 8
            return stack
        }

        return [
            heading,
            row("Resolution", experimentalResolutionPicker),
            experimentalWarning,
        ]
    }
#endif

    private var isOffConsole: Bool {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return (session?[kCGSessionOnConsoleKey as String] as? Bool) == false
    }

    private func updateRecentAccounts() {
        let defaults = UserDefaults.standard
        var recent = defaults.stringArray(forKey: "recentAccounts") ?? []
        if let lastAccount {
            recent.removeAll { $0.caseInsensitiveCompare(lastAccount) == .orderedSame }
            recent.insert(lastAccount, at: 0)
        }
        recent = Array(recent.prefix(8))
        defaults.set(recent, forKey: "recentAccounts")
        account.removeAllItems()
#if RMACDP_EXPERIMENTAL
        let homes = (try? FileManager.default.contentsOfDirectory(atPath: "/Users")) ?? []
        let choices = AgentSetup.accountChoices(recent: recent, homes: homes, current: getuid()) { name in
            guard let entry = getpwnam(name)?.pointee, let directory = entry.pw_dir else { return nil }
            return (entry.pw_uid, String(cString: directory))
        }
        account.addItems(withObjectValues: choices)
#else
        account.addItems(withObjectValues: recent)
#endif
    }

    private func updateConnectionStatus() {
#if RMACDP_EXPERIMENTAL
        let hidden = desktopViewers.values.filter(\.isHidden).count
        let label = desktopViewers.count == 1 ? "1 viewer" : "\(desktopViewers.count) viewers"
        connectionStatus.stringValue = desktopViewers.isEmpty ? "No viewer open"
            : label + (hidden > 0 ? "  ·  \(hidden) in the background" : "")
        disconnect.title = desktopViewers.count > 1 ? "Disconnect All" : "Disconnect"
        disconnect.toolTip = "Closes the viewer and ends its connection. The account stays signed in. Stop any macro there first."
        disconnect.isEnabled = !desktopViewers.isEmpty
#else
        guard let port else { return }
        let tunnels = activeConnections == 1 ? "1 open tunnel" : "\(activeConnections) open tunnels"
        connectionStatus.stringValue = "127.0.0.1:\(port.rawValue)  ·  \(tunnels)"
        disconnect.isEnabled = activeConnections > 0 || !desktopViewers.isEmpty
#endif
    }

    private var username: String {
        account.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func updateConnectButton() {
        let ready = port != nil && probe == nil && !openingViewer
        let name = username
        let differentAccount = !name.isEmpty && name.caseInsensitiveCompare(NSUserName()) != .orderedSame
        connect.title = differentAccount && name.count <= 18 ? "Connect to \(name)" : "Connect"
#if RMACDP_EXPERIMENTAL
        if desktopViewers.values.contains(where: { $0.targetAccount.caseInsensitiveCompare(name) == .orderedSame }) {
            connect.title = name.count <= 18 ? "Show \(name)" : "Show"
        }
        let shieldReady = inputShield.isActive
        connect.isEnabled = ready && differentAccount && shieldReady
        reconnect.isEnabled = ready && lastAccount != nil && shieldReady
        let busy = probe != nil || openingViewer
        if busy {
            busySpinner.startAnimation(nil)
        } else {
            busySpinner.stopAnimation(nil)
        }
        let pickersEnabled = !busy && desktopViewers.isEmpty
        experimentalResolutionPicker.isEnabled = pickersEnabled
        setupAction.isEnabled = pickersEnabled && installingAgentFor == nil
        relaunchPill.isEnabled = pickersEnabled
#else
        connect.isEnabled = ready && differentAccount
        reconnect.isEnabled = ready && lastAccount != nil
#endif
    }

    private func startRelay(preferredPort: NWEndpoint.Port) {
        do {
            let relay = try Relay(port: preferredPort)
            self.relay = relay
            relay.start(onReady: { port in
                DispatchQueue.main.async {
                    self.port = port
                    self.updateConnectButton()
                    self.updateConnectionStatus()
                    if let name = self.launchAccount {
                        self.launchAccount = nil
                        self.openViewer(username: name)
                    }
                }
            }, onError: { error in
                DispatchQueue.main.async {
                    if preferredPort != .any, error == .posix(.EADDRINUSE) {
                        self.startRelay(preferredPort: .any)
                    } else {
                        self.connectionStatus.stringValue = "Local relay unavailable"
                        self.status.stringValue = "Couldn’t start the local connection. \(error.localizedDescription)"
                    }
                }
            }, onConnectionsChanged: { count in
                DispatchQueue.main.async {
                    self.activeConnections = count
                    self.updateConnectionStatus()
                }
            })
        } catch {
            connectionStatus.stringValue = "Local relay unavailable"
            status.stringValue = "Couldn’t start the local connection. \(error.localizedDescription)"
        }
    }

    @objc private func disconnectViewer() {
#if RMACDP_EXPERIMENTAL
        disconnectViewers(closingApps: closeAppsOnClose.state == .on)
#else
        disconnectViewers()
#endif
    }

    /// Disconnects every viewer. Every account stays signed in. A safety
    /// disconnect also leaves the accounts' apps alone.
    private func disconnectViewers(closingApps: Bool = false, releasingDisplays: Bool = false) {
        // A probe that is still in flight must not outlive the disconnect:
        // finishProbe() only checks `probe === connection`, so leaving it set
        // let a late probe reopen a viewer and overwrite the status text.
        // Clear the property before cancelling so the state handler cannot
        // reach finishProbe() through the same reference.
        let pendingProbe = probe
        probe = nil
        pendingProbe?.cancel()
        consoleDisplayMonitor?.invalidate()
        consoleDisplayMonitor = nil
        builtInDisplayGuard = BuiltInDisplayGuard()
        openingViewer = false
#if RMACDP_EXPERIMENTAL
        connectionTicket = UUID()
        if connectingUID != nil { endConnecting() }
        let closing = desktopViewers.mapValues(\.targetAccount)
        if releasingDisplays { releaseSessions(of: Array(closing.keys)) }
        for userID in closing.keys { stopViewer(for: userID) }
        inputShield.resetAll()
        status.stringValue = !releasingDisplays && closing.keys.allSatisfy(isKept)
            ? "Disconnected. The account stays signed in, and you can connect to it again."
            : "Disconnected. The account stays signed in. Restart your Mac before you connect to it again."
        if closingApps {
            for (userID, name) in closing { closeApps(of: userID, username: name) }
        }
        viewerDisplayConfigurations.removeAll()
        pendingDisplayConfiguration = []
        updateConnectButton()
        updateConnectionStatus()
#else
        for viewer in desktopViewers.values { viewer.stop() }
        if !desktopViewers.isEmpty { WindowPlacementRepair.launch() }
        desktopViewers.removeAll()
        relay?.disconnectViewers()
        updateConnectButton()
        updateConnectionStatus()
        status.stringValue = "Viewers disconnected. Use Reconnect to open the last account."
#endif
    }

    /// Emergency path for the menu bar. The regular disconnect is idempotent, so
    /// invoking this while nothing is open is a harmless no-op.
    @objc func disconnectAllViewers() {
        disconnectViewer()
    }

    private func stopViewer(for userID: uid_t) {
#if RMACDP_EXPERIMENTAL
        inputShield.reset(uid: userID)
#endif
        if let viewer = desktopViewers.removeValue(forKey: userID) {
            viewer.stop()
            WindowPlacementRepair.launch()
        }
#if RMACDP_EXPERIMENTAL
        viewerDisplayConfigurations.removeValue(forKey: userID)
#endif
        if desktopViewers.isEmpty {
            consoleDisplayMonitor?.invalidate()
            consoleDisplayMonitor = nil
            builtInDisplayGuard = BuiltInDisplayGuard()
        }
        updateConnectionStatus()
    }

#if RMACDP_EXPERIMENTAL
    /// Caches a verified LogoutComplete log snapshot for a stale /dev/console
    /// state so the second pre-load guard check and subsequent connects skip
    /// redundant 6-hour `log show` CLI scans. Invalidated immediately whenever
    /// any live source changes (launchctl, who, console owner, or target login).
    private final class VerifiedLogoutLogCache: @unchecked Sendable {
        struct Key: Equatable {
            let targetUserID: uid_t
            let targetUserName: String
            let consoleOwnerUID: uid_t?
            let whoOutput: String
        }
        private struct Entry {
            let key: Key
            let logOutput: String
            let recordedAt: Date
        }
        private let lock = NSLock()
        private var entries: [uid_t: Entry] = [:]
        private static let ttl: TimeInterval = 6 * 3600

        func cachedLog(for key: Key, now: Date = Date()) -> String? {
            lock.lock()
            defer { lock.unlock() }
            guard let entry = entries[key.targetUserID],
                  entry.key == key,
                  now.timeIntervalSince(entry.recordedAt) <= Self.ttl else {
                return nil
            }
            return entry.logOutput
        }

        func store(logOutput: String, for key: Key, now: Date = Date()) {
            lock.lock()
            entries[key.targetUserID] = Entry(key: key, logOutput: logOutput, recordedAt: now)
            lock.unlock()
        }

        func invalidate(userID: uid_t) {
            lock.lock()
            entries.removeValue(forKey: userID)
            lock.unlock()
        }
    }

    nonisolated private let verifiedLogoutLogCache = VerifiedLogoutLogCache()

    private typealias ReadOnlyCommandResult = (status: Int32, output: String)

    private static var keeperDirectory: URL { savedPasswordsURL.deletingLastPathComponent() }

    /// Keeps a helper running for every account, with or without a viewer open.
    /// Screen Sharing can drop a connection made right after a sign-in, and
    /// without a helper or a viewer the display is gone until a restart.
    private func monitorKeptSessions() {
        keepSessions()
        guard keeperMonitor == nil else { return }
        let timer = Timer(timeInterval: 4, repeats: true) { [weak self] timer in
            guard let self, !self.keepRequests.isEmpty else {
                timer.invalidate()
                self?.keeperMonitor = nil
                return
            }
            self.keepSessions()
        }
        timer.tolerance = 0.5
        keeperMonitor = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func keepSessions() {
        for (userID, var request) in keepRequests where !request.password.isEmpty {
            let held = SessionKeeper.held(userID, in: Self.keeperDirectory) != nil
            if held || desktopViewers[userID] != nil {
                request.displaySeen = Date()
                if held, request.started.timeIntervalSinceNow < -60 { request.attempts = 0 }
                keepRequests[userID] = request
            } else if request.displaySeen.timeIntervalSinceNow < -SessionKeeper.displayGrace,
                      keeperProcesses[userID]?.isRunning != true {
                // The display may be gone. A helper started now would hold a
                // session that shares the built-in one.
                keepRequests.removeValue(forKey: userID)
                continue
            }
            let last = keeperProcesses[userID]
            guard !held, request.attempts < 6, last?.isRunning != true,
                  // The same wrong password again could lock the account.
                  request.attempts == 0 || last?.terminationStatus != SessionKeeper.refusedStatus,
                  SessionKeeper.ask(userID, in: Self.keeperDirectory) == nil,
                  // The helper's request would sign a signed-out account in.
                  consoleSessionEntries()?.contains(where: { $0.userID == userID }) == true,
                  let node = DesktopViewer.findNodeExecutable(),
                  let script = Bundle.main.url(forResource: "session-keeper", withExtension: "mjs") else { continue }
            keepRequests[userID]?.attempts += 1
            keepRequests[userID]?.started = Date()
            do {
                keeperProcesses[userID] = try SessionKeeper.start(
                    node: node, script: script, repairTool: WindowPlacementRepair.tool,
                    statusPath: SessionKeeper.statusPath(userID, in: Self.keeperDirectory), userID: userID,
                    username: request.username, password: request.password, displays: request.displays)
            } catch {
                NSLog("macRDP session keeper could not start: %@", error.localizedDescription)
            }
        }
    }

    private func isKept(_ userID: uid_t) -> Bool {
        SessionKeeper.held(userID, in: Self.keeperDirectory) != nil
    }

    /// Your own display matters more than the account's, so a safety
    /// disconnect drops the helper's connection too.
    private func releaseSessions(of userIDs: [uid_t]) {
        for userID in userIDs {
            keepRequests.removeValue(forKey: userID)
            if let process = keeperProcesses.removeValue(forKey: userID), process.isRunning { process.terminate() }
            if let helper = SessionKeeper.ask(userID, in: Self.keeperDirectory) { kill(helper.pid, SIGTERM) }
        }
    }

    /// Closing a viewer only hides it. The connection stays open, so the
    /// account keeps its display and forwarded input and a macro runs on.
    /// Removing that display is what triggers the macOS bugs.
    private func closeViewer(_ viewer: DesktopViewer, userID: uid_t, username: String) {
        guard desktopViewers[userID] === viewer else { return }
        if viewer.hide() {
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
            status.stringValue = "\(username) is still running in the background. Click Show to see it again."
        } else {
            stopViewer(for: userID)
            status.stringValue = "Viewer for \(username) closed."
        }
        updateConnectButton()
        updateConnectionStatus()
        if closeAppsOnClose.state == .on { closeApps(of: userID, username: username) }
    }

    /// Asks the account's own agent to close its apps and waits for the answer.
    private func closeApps(of userID: uid_t, username: String) {
        guard AgentSetup.inspect(username) == .ready else {
            status.stringValue = "\(username)’s apps are still open. Set up its background agent to close them from here."
            return
        }
        let request = CloseAppsRequest.requestPath(userID)
        let nonce = UUID().uuidString
        do {
            try CloseAppsRequest.text(nonce: nonce).write(toFile: request, atomically: true, encoding: .utf8)
        } catch {
            status.stringValue = "Couldn’t ask \(username) to close its apps. \(error.localizedDescription)"
            return
        }
        status.stringValue = "Closing \(username)’s apps…"
        let deadline = Date().addingTimeInterval(15)
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] timer in
            let answer = CloseAppsRequest.answerPath(userID)
            let remaining = AgentSetup.regular(answer, owner: userID)
                ? (try? String(contentsOfFile: answer, encoding: .utf8))
                    .flatMap { CloseAppsRequest.remaining($0, nonce: nonce) } : nil
            guard remaining != nil || Date() >= deadline else { return }
            timer.invalidate()
            unlink(request)
            switch remaining {
            case nil: self?.status.stringValue = "\(username)’s background agent did not answer, so its apps may still be open."
            case 0: self?.status.stringValue = "Closed \(username)’s apps. The account is still signed in."
            default: self?.status.stringValue = "Some of \(username)’s apps couldn’t be closed. The account is still signed in."
            }
        }
        RunLoop.main.add(timer, forMode: .common)
    }

    /// Quitting ends the connection, which closing a viewer no longer does.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Never hold up a restart or shutdown with a question.
        let reason = NSAppleEventManager.shared().currentAppleEvent?
            .attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason))
        let names = desktopViewers.values.map(\.targetAccount).sorted().joined(separator: " and ")
        let kept = desktopViewers.keys.allSatisfy(isKept)
        guard reason == nil, !names.isEmpty else { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = "Quit macRDP and disconnect \(names)?"
        alert.informativeText = "Stop any macro there first. macRDP sends its clicks and key presses to that account, so once macRDP quits they may land on your own desktop.\n\n"
            + (kept ? "The account stays signed in, and you can open macRDP and connect again."
                    : "The account stays signed in, but its display goes away. You’ll need to restart your Mac to see its desktop properly again.")
            + "\n\nTo keep a macro running, close the viewer and leave macRDP open."
        alert.addButton(withTitle: "Quit")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn ? .terminateNow : .terminateCancel
    }
#endif

    func applicationWillTerminate(_ notification: Notification) {
#if RMACDP_EXPERIMENTAL
        preparingViewer?.stop()
        preparingViewer = nil
#endif
        for viewer in desktopViewers.values { viewer.stop() }
        if !desktopViewers.isEmpty { WindowPlacementRepair.launch() }
        desktopViewers.removeAll()
    }

    /// Reads the built-in panel state from CoreGraphics.
    ///
    /// The display list is re-resolved on every call rather than caching a
    /// `CGDirectDisplayID`, because macOS recycles and invalidates those IDs
    /// when the display configuration changes; a stale ID would otherwise read
    /// as permanently inactive and trigger a false disconnect.
    private func currentBuiltInDisplayState() -> BuiltInDisplayState {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success else { return .enumerationFailed }
        guard count > 0 else { return .absent }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &displays, &count) == .success else {
            return .enumerationFailed
        }
        let builtIns = displays.prefix(Int(count)).filter { CGDisplayIsBuiltin($0) != 0 }
        guard !builtIns.isEmpty else { return .absent }
        return builtIns.contains { CGDisplayIsActive($0) != 0 } ? .active : .inactive
    }

#if RMACDP_EXPERIMENTAL
#endif

    /// Disconnects viewers if macOS deactivates a built-in display, which can
    /// strand the physical panel behind a remote session. Every built-in
    /// display is covered, not only the main one, and the display list is
    /// re-resolved on each tick to avoid stale display IDs. The check is
    /// skipped entirely while this process is not the console session.
    ///
    /// A session that starts with no built-in panel (clamshell or a desktop
    /// Mac) is not monitored, so a lid that is already closed cannot cause a
    /// false disconnect. Enumeration failures keep the monitor alive because
    /// they say nothing about the panel; they also do not reset the debounce.
    private func monitorBuiltInDisplay() {
        guard consoleDisplayMonitor == nil else { return }
        let initial = currentBuiltInDisplayState()
        let offConsole = isOffConsole
        guard BuiltInDisplayGuard.shouldMonitor(initial: initial, isOffConsole: offConsole) else {
            return
        }
        builtInDisplayGuard = BuiltInDisplayGuard()
        _ = builtInDisplayGuard.observe(initial, isOffConsole: false)
        let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self else { return }
            let state = self.currentBuiltInDisplayState()
            let offConsole = self.isOffConsole
            switch self.builtInDisplayGuard.observe(state, isOffConsole: offConsole) {
            case .disconnect:
#if RMACDP_EXPERIMENTAL
                self.disconnectViewers(releasingDisplays: true)
#else
                self.disconnectViewers()
#endif
                self.window.deminiaturize(nil)
                self.window.makeKeyAndOrderFront(nil)
                self.status.stringValue = "Disconnected because macOS deactivated your built-in display."
            case .none:
                break
            }
        }
        timer.tolerance = 0.05
        consoleDisplayMonitor = timer
        RunLoop.main.add(timer, forMode: .common)
    }

#if RMACDP_EXPERIMENTAL
    /// Closes the viewer of an account that signed out by itself. Its picture
    /// is dead by then, and that sign-out can freeze the built-in display or
    /// break window placement. Closing the viewer starts the repair for both.
    private func monitorViewedSessions() {
        guard viewedSessionMonitor == nil else { return }
        var watch = ViewedSessionWatch()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] timer in
            guard let self, !self.desktopViewers.isEmpty else {
                timer.invalidate()
                self?.viewedSessionMonitor = nil
                return
            }
            let ended = watch.ended(viewed: Set(self.desktopViewers.keys),
                                    entries: self.consoleSessionEntries())
            for userID in ended {
                self.stopViewer(for: userID)
                self.keepRequests.removeValue(forKey: userID)
                self.status.stringValue = "The account signed out, so its viewer was closed."
            }
        }
        timer.tolerance = 0.2
        viewedSessionMonitor = timer
        RunLoop.main.add(timer, forMode: .common)
    }
#endif

    /// Warns on elevated memory pressure and disconnects every viewer on
    /// critical pressure. Disconnect is idempotent and nothing reconnects
    /// automatically: the user decides whether to try again.
    private func monitorMemoryPressure() {
        guard memoryPressureMonitor == nil else { return }
        let source = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical],
                                                             queue: .main)
        source.setEventHandler { [weak self] in
            guard let self, let event = self.memoryPressureMonitor?.data else { return }
            self.handleMemoryPressure(event)
        }
        memoryPressureMonitor = source
        source.activate()
    }

    private func handleMemoryPressure(_ event: DispatchSource.MemoryPressureEvent) {
        if event.contains(.critical) {
            guard !desktopViewers.isEmpty || preparingViewer != nil || probe != nil || activeConnections > 0 else { return }
            disconnectViewers()
            status.stringValue = "Disconnected all viewers because memory pressure is critical."
            return
        }
        guard event.contains(.warning) else { return }
        if desktopViewers.isEmpty && probe == nil && activeConnections == 0 {
            status.stringValue = "Memory pressure is high."
        } else {
            status.stringValue = "Memory pressure is high. Disconnect a viewer if this Mac slows down."
        }
    }

    @objc private func reconnectViewer() {
        guard let lastAccount else { return }
        openViewer(username: lastAccount)
    }

    @objc private func connectViewer() {
        openViewer(username: username)
    }

    /// True when the account has a live graphical login on this Mac. Screen
    /// Sharing attaches to that session and moves the physical display onto
    /// the remote session's virtual display, which blacks out the local
    /// screen. Connecting while this account owns the physical display is the
    /// only way that happens, so that is the condition to refuse.
    private var runningUserOwnsConsole: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) ?? false
    }

#if RMACDP_EXPERIMENTAL
    /// Runs a read-only diagnostic command and returns its combined output.
    /// Nothing here changes a setting or a session.
    nonisolated private func readOnlyCommand(_ path: String,
                                 _ arguments: [String]) -> (status: Int32, output: String)? {
        Self.runReadOnlyCommand(path, arguments)
    }

    nonisolated private static func runReadOnlyCommand(_ path: String,
                                 _ arguments: [String]) -> (status: Int32, output: String)? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
        } catch {
            return nil
        }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    /// Reads SCDynamicStore's console user session list. Only the fields the
    /// guard compares are kept; anything missing stays nil and refuses there.
    nonisolated private func consoleSessionEntries() -> [ConsoleSessionEntry]? {
        guard let store = SCDynamicStoreCreate(nil, "macRDP" as CFString, nil, nil),
              let value = SCDynamicStoreCopyValue(
                store, "State:/Users/ConsoleUser" as CFString) as? [String: Any],
              let sessions = value["SessionInfo"] as? [[String: Any]] else { return nil }
        return sessions.map { session in
            ConsoleSessionEntry(
                userName: session["kCGSSessionUserNameKey"] as? String,
                userID: (session["kCGSSessionUserIDKey"] as? NSNumber)?.uint32Value,
                onConsole: session["kCGSSessionOnConsoleKey"] as? Bool)
        }
    }

    /// Owner of /dev/console: the account the physical console belongs to.
    nonisolated private func consoleDeviceOwnerUID() -> uid_t? {
        var info = stat()
        guard stat("/dev/console", &info) == 0 else { return nil }
        return info.st_uid
    }

    /// Bounded log windows: older sessions refuse instead of being guessed.
    nonisolated private static let fixedResolutionLogWindow = "6h"

    /// Reads loginwindow's own session and logout records. Read-only and
    /// narrowly filtered; a failed or unreadable read stays nil and refuses.
    nonisolated private func loginwindowLogOutput(since window: String) -> String? {
        let log = readOnlyCommand("/usr/bin/log", [
            "show", "--last", window, "--style", "syslog", "--predicate",
            "process == \"loginwindow\" AND (eventMessage CONTAINS \"LogoutComplete\" OR eventMessage CONTAINS \"final sessionDictionary\")",
        ])
        guard let log, log.status == 0 else { return nil }
        return log.output
    }

    /// Reuses a verified LogoutComplete log when all live sources match the
    /// exact proven snapshot; otherwise checks a fast recent window first and
    /// falls back to the full bounded window only if the fast window is absent.
    nonisolated private func loginwindowLogOutput(
        since fullWindow: String,
        username: String, userID: uid_t, consoleOwner: uid_t?,
        whoOutput: String?, fastWindow: String
    ) -> String? {
        let cacheKey = whoOutput.map {
            VerifiedLogoutLogCache.Key(
                targetUserID: userID,
                targetUserName: username.lowercased(),
                consoleOwnerUID: consoleOwner,
                whoOutput: $0)
        }
        if let cacheKey, let cached = verifiedLogoutLogCache.cachedLog(for: cacheKey) {
            return cached
        }
        if let fast = loginwindowLogOutput(since: fastWindow) {
            let state = FixedResolutionGuard.loginwindowLog(
                fast, targetUserName: username, targetUserID: userID)
            if state == .loggedOut {
                if let cacheKey { verifiedLogoutLogCache.store(logOutput: fast, for: cacheKey) }
                return fast
            }
            if state == .loggedIn {
                verifiedLogoutLogCache.invalidate(userID: userID)
                return fast
            }
        }
        let full = loginwindowLogOutput(since: fullWindow)
        if let full {
            let state = FixedResolutionGuard.loginwindowLog(
                full, targetUserName: username, targetUserID: userID)
            if state == .loggedOut, let cacheKey {
                verifiedLogoutLogCache.store(logOutput: full, for: cacheKey)
            } else if state == .loggedIn {
                verifiedLogoutLogCache.invalidate(userID: userID)
            }
        }
        return full
    }

    /// Decides whether this connection may ask for a display size. Called before
    /// the probe and again immediately before the viewer loads. Only positive
    /// evidence that the account is signed out allows a size.
    nonisolated private func displayDecision(username: String, userID: uid_t) async -> FixedResolutionDecision {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let loginDone = (session?[kCGSessionLoginDoneKey as String] as? Bool) ?? false
        let onConsole = session?[kCGSessionOnConsoleKey as String] as? Bool
        // Positive evidence only: a missing flag or an unfinished login is
        // unknown, and unknown refuses.
        let console = FixedResolutionGuard.consoleSession(
            onConsole: loginDone ? onConsole : nil)
        let owner = FixedResolutionGuard.consoleOwner(
            consoleUserName: session?[kCGSessionUserNameKey as String] as? String,
            currentUserName: NSUserName())
        async let whoTask = Task.detached(priority: .userInitiated) {
            Self.runReadOnlyCommand("/usr/bin/who", [])
        }.value
        async let domainTask = Task.detached(priority: .userInitiated) {
            Self.runReadOnlyCommand("/bin/launchctl", ["print", "gui/\(userID)"])
        }.value
        async let processTableTask = Task.detached(priority: .userInitiated) {
            // Only the executable name is needed. Keep every UID, including
            // other users' loginwindows, without materializing full paths.
            Self.runReadOnlyCommand("/bin/ps", ["-axo", "uid=,ucomm="])
        }.value
        let (who, domain, tableResult) = await (whoTask, domainTask, processTableTask)
        let processTable = tableResult?.status == 0 ? tableResult : nil
        let consoleEntries = consoleSessionEntries()
        let consoleOwner = consoleDeviceOwnerUID()
        let domainState = domain.map {
            FixedResolutionGuard.launchctlDomain(status: $0.status, output: $0.output)
        }
        let consoleList = FixedResolutionGuard.consoleSessionList(
            consoleEntries, currentUserName: NSUserName(), currentUserID: getuid(),
            targetUserName: username, targetUserID: userID)
        let needsLoginwindowLog = FixedResolutionGuard.needsLoginwindowLog(
            owner: consoleOwner, domain: domainState, consoleList: consoleList,
            processTable: processTable?.output, currentUserID: getuid(), targetUserID: userID)
        if !needsLoginwindowLog && domainState == .exists {
            verifiedLogoutLogCache.invalidate(userID: userID)
        }
        let loginwindowLog = needsLoginwindowLog
            ? loginwindowLogOutput(since: Self.fixedResolutionLogWindow,
                username: username, userID: userID, consoleOwner: consoleOwner,
                whoOutput: who?.output, fastWindow: "1h")
            : nil
        let target = FixedResolutionGuard.accountSession(
            whoStatus: who?.status,
            whoOutput: who?.output,
            launchctlStatus: domain?.status,
            launchctlOutput: domain?.output,
            consoleEntries: consoleEntries,
            consoleDeviceOwnerUID: consoleOwner,
            processTableOutput: processTable?.output,
            currentUserName: NSUserName(),
            currentUserID: getuid(),
            targetUserName: username,
            targetUserID: userID,
            currentSessionOnConsole: loginDone ? onConsole : nil,
            currentSessionUserName: session?[kCGSessionUserNameKey as String] as? String,
            loginwindowLogOutput: loginwindowLog)
        return FixedResolutionGuard.decide(console: console, owner: owner,
                                           targetIsCurrentUser: userID == getuid(),
                                           target: target)
    }
#endif

#if RMACDP_EXPERIMENTAL
    /// Explains once, before the first connection, what disconnecting can do
    /// to this account's screen.
    private func acceptDisconnectNotice() -> Bool {
        let key = "acceptedDisconnectNotice4"
        if UserDefaults.standard.bool(forKey: key) { return true }
        let alert = NSAlert()
        alert.messageText = "Before you connect"
        alert.informativeText = """
            macRDP uses Apple’s Screen Sharing, which has macOS bugs that can affect your whole Mac. They happen when the second account signs out or its display goes away, so macRDP avoids both.

            • Closing the viewer only hides it. The second account stays signed in and its apps keep running. Click Show to see it again.

            • After Disconnect or Quit, a small helper stays connected to the second account so its display isn’t removed and you can connect again. It never sends input or shows a picture. If the helper stops, your screen may flicker, and you’ll need to restart your Mac for a clean picture.

            • Stop any macro in the second account before you disconnect or quit. macRDP is what delivers its clicks and key presses.

            • Don’t sign the second account out. That can freeze your screen or leave a macOS audio service using most of a CPU core. One Mac crashed while this was happening. Restart your Mac to sign it out.

            Save your work in both accounts before you disconnect or restart.
            """
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return false }
        UserDefaults.standard.set(true, forKey: key)
        return true
    }

    /// A signed-in account that lost its display, because no viewer or helper
    /// stayed connected, shares the built-in one. macOS
    /// then sends pixels from both desktops, whatever the viewer asks for.
    private func acceptMixedPicture(_ username: String) -> Bool {
        let alert = NSAlert()
        alert.messageText = "\(username) is already signed in"
        alert.informativeText = "macOS won’t give it its own display again until you restart your Mac. If you connect now, the picture will mix parts of your desktop with \(username)’s, and a macro there may not work.\n\nFor a clean picture, save your work in both accounts, restart your Mac and connect again."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Connect Anyway")
        return alert.runModal() == .alertSecondButtonReturn
    }
#endif

    private func openViewer(username: String) {
        guard let port, probe == nil, !openingViewer else { return }
#if RMACDP_EXPERIMENTAL
        status.toolTip = nil
        let timing = SignInTiming()
#endif
        guard let user = getpwnam(username), user.pointee.pw_uid != getuid() else {
            status.stringValue = "Enter the short name of a different macOS account."
            return
        }
        let userID = user.pointee.pw_uid
        if !runningUserOwnsConsole {
            status.stringValue = "Another account is on the physical display. Switch back to yours first: connecting now would take the screen and black it out."
            return
        }
        if let viewer = desktopViewers[userID] {
#if RMACDP_EXPERIMENTAL
            if viewer.isHidden { status.stringValue = "Desktop connected · \(username)" }
#endif
            viewer.activate()
            updateConnectionStatus()
            return
        }

#if RMACDP_EXPERIMENTAL
        guard acceptDisconnectNotice() else { return }
        // Asking for a size while the account is signed in turns the built-in
        // display off. Check before any connection; unknown evidence refuses.
        let requestedDisplays = experimentalViewerResolutions
        let ticket = UUID()
        connectionTicket = ticket
        openingViewer = true
        updateConnectButton()
        connecting(userID, username, "Checking the account and display settings…")
        Task { @MainActor in
            let decision = await displayDecision(username: username, userID: userID)
            guard ticket == connectionTicket else { return }
            switch decision {
            case .proceed:
                pendingDisplayConfiguration = requestedDisplays
            case .attach:
                let connectAnyway = isKept(userID) || acceptMixedPicture(username)
                guard ticket == connectionTicket else { return }
                guard connectAnyway else {
                    endConnecting()
                    status.stringValue = "Not connected. Restart your Mac, then connect to \(username) before it signs in."
                    return
                }
                pendingDisplayConfiguration = []
            case .refuse(let problem):
                endConnecting()
                status.stringValue = problem
                return
            }
            timing.mark(.account)
            connecting(userID, username, "Checking Screen Sharing…")
            startProbe()
            // The probe callbacks run on the main queue. Prepare one hidden
            // viewer before yielding, without assigning credentials or loading a page.
            do {
                preparingViewer = try DesktopViewer.prepare(username: username, relayPort: port.rawValue,
                                                            timing: timing)
            } catch {
                let pending = probe
                probe = nil
                pending?.cancel()
                endConnecting()
                status.stringValue = error.localizedDescription
            }
        }
#else
        startProbe()
#endif

        func startProbe() {
            let connection = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
            probe = connection
            updateConnectButton()
            status.stringValue = "Checking Screen Sharing…"
            connection.stateUpdateHandler = { [weak self, weak connection] state in
                guard let self, let connection else { return }
                switch state {
                case .ready:
                    connection.receive(minimumIncompleteLength: 12, maximumLength: 12) { data, _, _, _ in
                        self.finishProbe(connection, available: data?.starts(with: Data("RFB ".utf8)) == true,
                                         username: username, userID: userID, port: port)
                    }
                case .failed:
                    self.finishProbe(connection, available: false, username: username, userID: userID, port: port)
                default:
                    break
                }
            }
            connection.start(queue: .main)
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak connection] in
                if let connection {
                    self.finishProbe(connection, available: false, username: username, userID: userID, port: port)
                }
            }
        }
    }

    private func finishProbe(_ connection: NWConnection, available: Bool, username: String,
                             userID: uid_t, port: NWEndpoint.Port) {
        guard probe === connection else { return }
        probe = nil
        connection.cancel()
        updateConnectButton()
#if RMACDP_EXPERIMENTAL
        // Use the configuration that was decided when the probe started, not
        // whatever the pickers say now.
        var displayConfiguration = pendingDisplayConfiguration
        pendingDisplayConfiguration = []
        preparingViewer?.timing?.mark(.probe)
#endif
        guard available else {
#if RMACDP_EXPERIMENTAL
            endConnecting()
#endif
            status.stringValue = "Screen Sharing did not answer. Check that it’s enabled in System Settings."
            return
        }
#if RMACDP_EXPERIMENTAL
        // Recheck before releasing the relay. The viewer also checks at page load.
        // The probe can take seconds, so the console owner or the target's login may have
        // changed. A refusal opens nothing.
        let ticket = connectionTicket
        connecting(userID, username, "Screen Sharing answered. Preparing the desktop…")
        Task { @MainActor in
            let decision = await displayDecision(username: username, userID: userID)
            guard ticket == connectionTicket else { return }
            switch decision {
            case .proceed:
                break
            case .attach:
                // It signed in after the first check, so nobody was asked yet.
                guard displayConfiguration.isEmpty else {
                    endConnecting()
                    status.stringValue = "\(username) signed in while macRDP was connecting. Connect again."
                    return
                }
            case .refuse(let problem):
                endConnecting()
                status.stringValue = problem
                return
            }
            preparingViewer?.timing?.mark(.recheck)
            startViewer()
        }
#else
        startViewer()
#endif

        func startViewer() {
            openingViewer = true
            updateConnectButton()
            status.stringValue = "Opening the embedded viewer…"
#if RMACDP_EXPERIMENTAL
            guard let viewer = preparingViewer else {
                endConnecting()
                status.stringValue = "Viewer preparation was interrupted. Try connecting again."
                return
            }
            preparingViewer = nil
            let timing = viewer.timing
            let enteredPassword = self.username == username ? currentPassword : ""
            if !enteredPassword.isEmpty {
                savePassword(enteredPassword, for: username)
            }
            viewer.installCredentials(username: username, password: enteredPassword)
            let requestedDisplays = experimentalViewerResolutions
            viewer.preferThousands = preferThousandsBox.state == .on
            viewer.autoSyncClipboard = autoSyncClipboardBox.state == .on
#else
            let viewer = DesktopViewer(username: username)
#endif
            viewer.targetAccount = username
#if RMACDP_EXPERIMENTAL
            viewer.onFocusChanged = { [weak self] focused in
                self?.inputShield.setFocusedViewerUID(focused ? userID : nil)
            }
#endif
            desktopViewers[userID] = viewer
#if RMACDP_EXPERIMENTAL
            viewerDisplayConfigurations[userID] = displayConfiguration
            viewer.experimentalResolutions = displayConfiguration
            viewer.fixedResolutionProblem = { [weak self] in
                guard let self else { return "macRDP closed before the viewer loaded." }
                switch await self.displayDecision(username: username, userID: userID) {
                case .proceed: return nil
                case .attach: return "\(username) signed in while macRDP was connecting. Connect again."
                case .refuse(let problem): return problem
                }
            }
            viewer.onFirstPicture = { [weak self, weak viewer] in
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.status.stringValue = "Desktop connected · \(username)"
                if displayConfiguration.isEmpty {
                    if let held = SessionKeeper.held(userID, in: Self.keeperDirectory) {
                        if [held.displays] != requestedDisplays {
                            self.status.stringValue += ". It keeps the display size it signed in with. Restart your Mac to change it."
                        }
                        self.keepRequests[userID] = KeepRequest(
                            username: username, password: enteredPassword, displays: held.displays)
                        self.monitorKeptSessions()
                    } else {
                        // Nothing proves this session still has its own display.
                        self.keepRequests.removeValue(forKey: userID)
                        self.status.stringValue += ". It was already signed in, so the picture may show parts of your own desktop. Restart your Mac to fix it."
                    }
                } else {
                    self.keepRequests[userID] = KeepRequest(
                        username: username, password: enteredPassword, displays: displayConfiguration[0])
                    self.monitorKeptSessions()
                }
                if let timing { self.status.toolTip = "Milliseconds from Connect\n" + timing.summary }
                viewer.onFirstPicture = nil
            }
#endif
            monitorBuiltInDisplay()
#if RMACDP_EXPERIMENTAL
            monitorViewedSessions()
            viewer.onRequestClose = { [weak self, weak viewer] in
                guard let self, let viewer else { return }
                self.closeViewer(viewer, userID: userID, username: username)
            }
#endif
            viewer.onClose = { [weak self, weak viewer] in
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.stopViewer(for: userID)
                self.status.stringValue = "Viewer for \(username) closed."
            }
            viewer.onFailure = { [weak self, weak viewer] message in
                // Ignore a late failure from a viewer that was already replaced or
                // disconnected; only stop the viewer this failure belongs to.
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.stopViewer(for: userID)
                self.status.stringValue = message
                self.updateConnectButton()
            }
            do {
                try viewer.start(relayPort: port.rawValue) { [weak self] result in
                    guard let self else { return }
#if RMACDP_EXPERIMENTAL
                    guard ticket == self.connectionTicket else { return }
                    self.endConnecting()
#endif
                    self.openingViewer = false
                    switch result {
                    case .success:
                        let accountText = self.account.stringValue
                        self.lastAccount = username
                        UserDefaults.standard.set(username, forKey: "account")
                        self.updateRecentAccounts()
                        self.account.stringValue = accountText
                        self.status.stringValue = "Signing in to \(username)…"
                        if self.minimizeLauncher.state == .on { self.window.miniaturize(nil) }
                    case .failure(let error):
                        self.stopViewer(for: userID)
                        self.status.stringValue = error.localizedDescription
                    }
                    self.updateConnectButton()
                    self.updateConnectionStatus()
                }
            } catch {
                openingViewer = false
#if RMACDP_EXPERIMENTAL
                endConnecting()
#endif
                stopViewer(for: userID)
                updateConnectButton()
                status.stringValue = error.localizedDescription
            }
        }
    }
}

#if RMACDP_EXPERIMENTAL
/// Notices when a viewed account signs out by itself, from its Apple menu.
struct ViewedSessionWatch {
    private var signedIn: Set<uid_t> = []

    /// Accounts whose session ended since the last reading. An account counts
    /// only after it was seen signed in, and an unreadable list changes nothing.
    mutating func ended(viewed: Set<uid_t>, entries: [ConsoleSessionEntry]?) -> Set<uid_t> {
        guard let entries else { return [] }
        let present = viewed.intersection(entries.compactMap(\.userID))
        let gone = signedIn.intersection(viewed).subtracting(present)
        signedIn = present
        return gone
    }
}
#endif

#if RMACDP_EXPERIMENTAL
// BEGIN session-keeper
/// Keeps an account's private display alive between viewers. macOS removes it
/// about 15 seconds after the last connection closes and only makes a new one at
/// a fresh sign-in. The helper is one more connection that never asks for a
/// picture. It runs on its own, so it outlives macRDP.
enum SessionKeeper {
    struct Held: Equatable { var pid: pid_t, displays: String }
    static let refusedStatus: Int32 = 2
    /// How long after the last sign of the display a new helper may still join.
    /// With the helper's own 8 seconds to start, this stays under macOS's 15.
    static let displayGrace: TimeInterval = 6

    static func statusPath(_ userID: uid_t, in directory: URL) -> String {
        directory.appendingPathComponent("keeper-\(userID).sock").path
    }

    /// The helper's answer is "held <displays>".
    static func displays(fromAnswer answer: String) -> String? {
        let words = answer.split(whereSeparator: \.isWhitespace)
        return words.count == 2 && words[0] == "held" ? String(words[1]) : nil
    }

    static func held(_ userID: uid_t, in directory: URL) -> Held? {
        guard let helper = ask(userID, in: directory),
              let displays = displays(fromAnswer: helper.answer) else { return nil }
        return Held(pid: helper.pid, displays: displays)
    }

    /// Asks the helper itself. A file left over from one that died never
    /// answers. One that is joining again answers, but holds nothing yet.
    static func ask(_ userID: uid_t, in directory: URL) -> (pid: pid_t, answer: String)? {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let path = Array(statusPath(userID, in: directory).utf8)
        guard path.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path) }
        let socket = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard socket >= 0 else { return nil }
        defer { close(socket) }
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(socket, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0 else { return nil }
        var pid: pid_t = 0
        var size = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(socket, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0, pid > 1 else { return nil }
        var bytes = [UInt8](repeating: 0, count: 128)
        let count = read(socket, &bytes, bytes.count)
        guard count > 0 else { return nil }
        return (pid, String(decoding: bytes[..<count], as: UTF8.self))
    }

    /// Starts the helper. The password goes through a pipe, never the arguments.
    static func start(node: String, script: URL, repairTool: URL, statusPath: String, userID: uid_t,
                      username: String, password: String, displays: String) throws -> Process {
        let input = Pipe()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [script.path, "5900", statusPath, repairTool.path, String(userID)]
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        // Written before the launch: the pipe holds it, and nothing can be
        // gone from the other end yet.
        try input.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(
            ["username": username, "password": password, "displays": displays]))
        try input.fileHandleForWriting.close()
        try process.run()
        return process
    }
}
// END session-keeper
#endif

/// Starts the separate tool that repairs window placement after a Screen
/// Sharing display goes away. It isn't part of this app's own executable:
/// macOS would take it for a running macRDP and refuse to reopen the app.
enum WindowPlacementRepair {
    static var tool: URL {
        Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/rmacdp-window-repair")
    }

    static func launch() {
        let process = Process()
        process.executableURL = tool
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            NSLog("macRDP window repair could not start: %@", error.localizedDescription)
        }
    }
}

// Old LaunchAgents must never open a viewer or compete with the dedicated agent.

if CommandLine.arguments.dropFirst().first == "--logout-agent" { exit(0) }


if CommandLine.arguments.dropFirst().first == "--resolution-agent" {
    // Legacy launch agent. The virtual-display feature is gone; idle quietly so an
    // already-loaded job does not open a window or touch any display.
    RunLoop.main.run()
} else if CommandLine.arguments.dropFirst().first == "--relay-only" {
    let port = CommandLine.arguments.dropFirst(2).first.flatMap(NWEndpoint.Port.init) ?? .any
    let relay = try Relay(port: port)
    relay.start(onReady: { port in
        print(port.rawValue)
        fflush(stdout)
    }, onError: { error in
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        exit(1)
    })
    withExtendedLifetime(relay) { dispatchMain() }
} else {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    let menu = NSMenu()
    let appItem = NSMenuItem()
#if RMACDP_EXPERIMENTAL
    let appMenu = NSMenu(title: "macRDP")
    appMenu.addItem(withTitle: "About macRDP",
                    action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
                    keyEquivalent: "")
    appMenu.addItem(.separator())
#else
    let appMenu = NSMenu()
#endif
    let disconnectAll = appMenu.addItem(withTitle: "Disconnect All Viewers",
                                        action: #selector(AppDelegate.disconnectAllViewers),
                                        keyEquivalent: "d")
    disconnectAll.keyEquivalentModifierMask = [.command, .shift]
    disconnectAll.target = delegate
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit macRDP", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    menu.addItem(appItem)
    let editItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = editMenu
    menu.addItem(editItem)
#if RMACDP_EXPERIMENTAL
    let windowItem = NSMenuItem()
    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    let centerItem = windowMenu.addItem(withTitle: "Center Launcher",
                                        action: #selector(AppDelegate.centerLauncherWindow),
                                        keyEquivalent: "")
    centerItem.target = delegate
    windowMenu.addItem(.separator())
    windowMenu.addItem(withTitle: "Bring All to Front",
                       action: #selector(NSApplication.arrangeInFront(_:)),
                       keyEquivalent: "")
    windowItem.submenu = windowMenu
    menu.addItem(windowItem)
    app.windowsMenu = windowMenu
#endif
    app.mainMenu = menu
    app.run()
}
