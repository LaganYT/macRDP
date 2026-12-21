import AppKit
import Carbon
import Darwin

// This agent is independent of the viewer: it never opens or launches it.

// MARK: - Automation readiness

/// Whether this agent may control System Events. The raw value is exactly the
/// content of the readiness file.
enum AutomationReadiness: String {
    case ready
    case denied
    case unknown
}

/// Publishes the Automation readiness of this account.
///
/// The check never prompts: an undecided permission reports `unknown` instead
/// of showing a dialog. The report is a user-owned file in the sticky
/// acknowledgement directory created by the installer, so the app can tell
/// "not allowed yet" from "agent not installed" without asking for a password.
enum ReadinessReporter {
    static let directory = "/Library/Application Support/RmacDP/acks"
    private static let loginwindowBundleID = "com.apple.loginwindow"
    private static let systemEventsBundleID = "com.apple.systemevents"

    static func path(for uid: uid_t = getuid()) -> String {
        "\(directory)/readiness-\(uid)"
    }

    /// Nonprompting Automation check against loginwindow (primary fast logout
    /// target, always running in Aqua) and System Events (fallback).
    static func current() -> AutomationReadiness {
        func probe(_ targetBundleID: String) -> OSStatus {
            var address = AEAddressDesc()
            let bundleID = Array(targetBundleID.utf8)
            let created = bundleID.withUnsafeBytes { bytes in
                AECreateDesc(DescType(typeApplicationBundleID), bytes.baseAddress,
                             bytes.count, &address)
            }
            guard created == noErr else { return OSStatus(created) }
            defer { AEDisposeDesc(&address) }
            return AEDeterminePermissionToAutomateTarget(
                &address, AEEventClass(typeWildCard), AEEventID(typeWildCard), false)
        }
        let lw = probe(loginwindowBundleID)
        if lw == noErr { return .ready }
        let se = probe(systemEventsBundleID)
        if se == noErr { return .ready }
        if se == OSStatus(errAEEventNotPermitted)
            || (lw == OSStatus(errAEEventNotPermitted) && se == OSStatus(procNotFound)) {
            return .denied
        }
        return .unknown
    }

    /// Writes exactly the readiness word. A private temp file plus rename keeps
    /// readers from seeing a partial file; the sticky directory stops another
    /// account's file from being replaced.
    @discardableResult
    static func publish(_ readiness: AutomationReadiness,
                        for uid: uid_t = getuid()) -> Bool {
        let destination = path(for: uid)
        let temporary = "\(directory)/.readiness-\(uid)-\(getpid())-\(UInt32.random(in: 0...UInt32.max))"
        let bytes = Array(readiness.rawValue.utf8)
        let descriptor = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)
        guard descriptor >= 0 else {
            NSLog("RmacDP readiness: cannot create %@ (errno %d)", temporary, errno)
            return false
        }
        defer { close(descriptor) }
        let written = bytes.withUnsafeBytes {
            Darwin.write(descriptor, $0.baseAddress, bytes.count)
        }
        guard written == bytes.count else {
            unlink(temporary)
            NSLog("RmacDP readiness: short write (errno %d)", errno)
            return false
        }
        fsync(descriptor)
        guard rename(temporary, destination) == 0 else {
            unlink(temporary)
            NSLog("RmacDP readiness: cannot publish %@ (errno %d)", destination, errno)
            return false
        }
        return true
    }
}

// MARK: - Consent

enum SetupInvitation {
    static func showRetry(currentInstall: Bool, onConsole: Bool, loginDone: Bool,
                          readiness: AutomationReadiness) -> Bool {
        currentInstall && onConsole && loginDone && readiness != .ready
    }

    static func shouldOffer(installation: String?, seen: String?, onConsole: Bool,
                            loginDone: Bool, readiness: AutomationReadiness) -> Bool {
        guard let installation, !installation.isEmpty, installation != seen else { return false }
        return showRetry(currentInstall: true, onConsole: onConsole, loginDone: loginDone, readiness: readiness)
    }

    static func installationID() -> String? {
        let path = "/Library/Application Support/RmacDP/installed-\(getuid())"
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == 0,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o022 == 0 else { return nil }
        return "\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    }
}

// Double-clicking the agent can request consent, but never triggers logout.
final class ConsentDelegate: NSObject, NSApplicationDelegate {
    private let invitationKey = "lastLogoutSetupInvitation"
    private var showing = false

    private let installation = SetupInvitation.installationID()
    private var nextCheck = Date().addingTimeInterval(4)
    private var retryItem: NSStatusItem?

    private func setRetryVisible(_ visible: Bool) {
        if !visible, let item = retryItem {
            NSStatusBar.system.removeStatusItem(item)
            retryItem = nil
        } else if visible && retryItem == nil {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.button?.title = "Finish Setup"
            item.button?.toolTip = "Check RmacDP logout permission"
            item.button?.setAccessibilityLabel("Finish RmacDP logout setup")
            item.button?.target = self
            item.button?.action = #selector(checkPermission)
            retryItem = item
        }
    }

    func offerSetup(readiness: AutomationReadiness) {
        guard !showing, Date() >= nextCheck, let installation else { return }
        nextCheck = Date().addingTimeInterval(10)
        let seen = UserDefaults.standard.string(forKey: invitationKey)
        guard SetupInvitation.installationID() == installation else {
            setRetryVisible(false)
            nextCheck = .distantFuture
            return
        }
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let onConsole = session?[kCGSessionOnConsoleKey as String] as? Bool == true
        let loginDone = session?[kCGSessionLoginDoneKey as String] as? Bool == true
        setRetryVisible(SetupInvitation.showRetry(currentInstall: true, onConsole: onConsole,
                                                 loginDone: loginDone, readiness: readiness))
        guard onConsole && loginDone && seen != installation else { return }
        guard SetupInvitation.shouldOffer(installation: installation, seen: seen,
            onConsole: onConsole, loginDone: loginDone, readiness: readiness) else {
            if readiness == .ready { UserDefaults.standard.set(installation, forKey: invitationKey) }
            return
        }
        showing = true
        let alert = NSAlert()
        alert.messageText = "Finish RmacDP logout setup for \(NSUserName())"
        alert.informativeText = "RmacDP uses System Events to log out this account when you disconnect. Checking permission won’t log you out." +
            (readiness == .denied ? "\n\nEnable System Events for RmacDP Logout Agent in System Settings → Privacy & Security → Automation, then check again." : "")
        alert.addButton(withTitle: "Check Permission")
        alert.addButton(withTitle: "Later")
        alert.informativeText += "\n\nYou can come back using Finish Setup in the menu bar."
        NSApp.activate(ignoringOtherApps: true)
        let response = alert.runModal()
        showing = false
        UserDefaults.standard.set(installation, forKey: invitationKey)
        if response == .alertFirstButtonReturn { checkPermission() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        checkPermission()
        return false
    }

    @objc func checkPermission() {
        guard !showing, let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true else { return }
        showing = true
        defer { showing = false }
        NSApp.activate(ignoringOtherApps: true)
        var error: NSDictionary?
        let probe = NSAppleScript(source: "tell application \"System Events\" to count processes")
        let allowed = probe?.executeAndReturnError(&error) != nil
        let readiness: AutomationReadiness
        if allowed {
            readiness = .ready
        } else if (error?[NSAppleScript.errorNumber] as? Int) == -1743 {
            readiness = .denied
        } else {
            readiness = .unknown
        }
        let reported = ReadinessReporter.publish(readiness)
        if allowed && reported { setRetryVisible(false) }
        let alert = NSAlert()
        alert.messageText = allowed ? "Logout permission is ready" : "Logout permission is missing"
        alert.informativeText = allowed ? "Save your work, then log out of this account from the Apple menu. Return to your main account to connect." :
            "In System Settings → Privacy & Security → Automation, allow RmacDP Logout Agent to control System Events."
        if allowed && !reported {
            alert.messageText = "Permission granted, but setup couldn’t save the result"
            alert.informativeText = "Return to the launcher and choose Repair Setup for this account."
        }
        if readiness == .denied {
            alert.addButton(withTitle: "Open Automation")
            alert.addButton(withTitle: "Later")
        }
        if alert.runModal() == .alertFirstButtonReturn, readiness == .denied,
           let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation") {
            NSWorkspace.shared.open(url)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let consent = ConsentDelegate()
app.delegate = consent
guard CommandLine.arguments.dropFirst().first == "--logout-agent" else {
    consent.checkPermission()
    exit(0)
}

// Runs inside the secondary macOS user's Aqua session. Watches for a
// root-owned logout request written by /usr/local/libexec/rmacdp-logout
// and issues System Events "log out" from this user's own GUI context.
final class RemoteLogoutAgent {
    private let uid = getuid()
    private let requestPath: String
    private let ackPath: String
    private let provenKey = "provenLogoutInstallation"
    private var lastNonce: String?
    private var handlingRequest = false
    private(set) var lastReadiness: AutomationReadiness?
    private var lastReadinessCheck = Date.distantPast
    private let readinessInterval: TimeInterval = 10

    init() {
        requestPath = "/Library/Application Support/RmacDP/logout-request-\(uid)"
        ackPath = "/Library/Application Support/RmacDP/acks/logout-ack-\(uid)"
    }

    var isOffConsole: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) == false
    }

    private func currentInstallationID() -> String? {
        let path = "/Library/Application Support/RmacDP/installed-\(uid)"
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == 0,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o022 == 0 else { return nil }
        return "\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    }

    /// A macOS update invalidates a proof collected on the old system, so the
    /// marker identity is bound to the running OS version.
    private var provenFingerprint: String? {
        guard let currentInstall = currentInstallationID() else { return nil }
        return "\(currentInstall)|\(ProcessInfo.processInfo.operatingSystemVersionString)"
    }

    /// Rechecks Automation permission without prompting. The value is written
    /// only when it changes, so granting access in System Settings while this
    /// agent runs is reflected without churn.
    func refreshReadiness(force: Bool = false) {
        let now = Date()
        guard force || now.timeIntervalSince(lastReadinessCheck) >= readinessInterval else { return }
        lastReadinessCheck = now
        var readiness = ReadinessReporter.current()
        if readiness == .unknown,
           let proven = provenFingerprint,
           UserDefaults.standard.string(forKey: provenKey) == proven {
            readiness = .ready
        }
        guard readiness != lastReadiness else { return }
        if ReadinessReporter.publish(readiness) {
            lastReadiness = readiness
        }
    }

    @discardableResult
    private func writeAck(_ text: String) -> Bool {
        do {
            try (text + "\n").write(toFile: ackPath, atomically: true, encoding: .utf8)
            return true
        } catch {
            NSLog("RmacDP logout acknowledgement failed (code %ld)", (error as NSError).code)
            return false
        }
    }

    func poll() {
        // App termination below runs a nested run loop, which can fire the
        // timer and directory watcher again. Never re-enter a request in flight.
        guard !handlingRequest else { return }
        handlingRequest = true
        defer { handlingRequest = false }
        guard uid != 0 else { return }
        refreshReadiness()
        var st = stat()
        guard lstat(requestPath, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFREG,
              st.st_uid == 0 else { return }
        guard let raw = try? String(contentsOfFile: requestPath, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        let parts = raw.split(separator: ":", maxSplits: 1)
        guard parts.count == 2,
              let epoch = TimeInterval(parts[1]) else { return }
        let nonce = String(parts[0])
        guard nonce != lastNonce else { return }
        let age = Date().timeIntervalSince1970 - epoch
        guard age <= 30, age >= 0 else { return }

        guard isOffConsole else {
            writeAck("\(nonce):err:Refused: this session is on the physical display.")
            return
        }

        guard writeAck("\(nonce):accepted") else { return }
        // Only remember the nonce after the progress ack succeeds, or a
        // transient write failure would drop the request permanently.
        lastNonce = nonce
        // Never act on a request withdrawn or replaced during acknowledgement.
        guard isOffConsole,
              let current = try? String(contentsOfFile: requestPath, encoding: .utf8),
              current.trimmingCharacters(in: .whitespacesAndNewlines) == raw else {
            writeAck("\(nonce):err:Session or request changed before logout.")
            return
        }
        if let before = onBeforeLogout {
            before()
            if let displayRemoved = removeSharingDisplay, !displayRemoved() {
                writeAck("\(nonce):err:The Screen Sharing display is still attached, so signing out could freeze the built-in screen. Try again in 15 seconds.")
                return
            }
            guard isOffConsole else {
                writeAck("\(nonce):err:Refused: session moved to the physical display.")
                return
            }
            // The preparation can take seconds. Re-check the request and its
            // lifetime before sending logout, and leave the session alone if
            // the helper withdrew it or the request aged out.
            var currentStat = stat()
            guard lstat(requestPath, &currentStat) == 0,
                  (currentStat.st_mode & S_IFMT) == S_IFREG,
                  currentStat.st_uid == 0,
                  let currentRequest = try? String(contentsOfFile: requestPath, encoding: .utf8),
                  currentRequest.trimmingCharacters(in: .whitespacesAndNewlines) == raw else {
                writeAck("\(nonce):err:Session or request changed during logout preparation.")
                return
            }
            let currentAge = Date().timeIntervalSince1970 - epoch
            guard currentAge <= 30, currentAge >= 0 else {
                writeAck("\(nonce):err:Logout request expired before logout could complete.")
                return
            }
        }
        var errorDict: NSDictionary?
        let script = preparedLogoutScript ?? Self.makeLogoutScript()
        if script?.executeAndReturnError(&errorDict) != nil {
            if let proven = provenFingerprint {
                UserDefaults.standard.set(proven, forKey: provenKey)
            }
            ReadinessReporter.publish(.ready)
            lastReadiness = .ready
            writeAck("\(nonce):ok")
        } else {
            // A failed logout must clear any old proof immediately instead of
            // reporting readiness that no longer holds.
            UserDefaults.standard.removeObject(forKey: provenKey)
            let msg = (errorDict?[NSAppleScript.errorMessage] as? String)
                ?? "System Events denied the logout request."
            writeAck("\(nonce):err:\(msg)")
        }
    }

    var onBeforeLogout: (() -> Void)?
    /// Returns false when the Screen Sharing display could not be removed.
    var removeSharingDisplay: (() -> Bool)?
    var preparedLogoutScript: NSAppleScript?

    static func makeLogoutScript() -> NSAppleScript? {
        // Try kAEReallyLogOut first (same normal graceful logout as ⌥⇧⌘Q,
        // without the 60-second confirmation dialog). Fall back to System
        // Events if loginwindow Automation is not authorized.
        NSAppleScript(source: """
            with timeout of 25 seconds
                try
                    tell application "loginwindow" to «event aevtrlgo»
                on error
                    tell application "System Events" to log out
                end try
            end timeout
            """)
    }
}

let agent = RemoteLogoutAgent()

/// Removes this account's Screen Sharing virtual display before logout.
///
/// ScreensharingAgent keeps the display for 15 seconds after the viewer
/// disconnects. If the session ends first, WindowServer destroys both together
/// and can stop sending frames to the built-in display until a restart.
enum SharingDisplay {
    private static let agentPath =
        "/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent"
    private static let vendor: UInt32 = 0x6161706c
    private static let model: UInt32 = 0x1234

    /// Nil when the display list cannot be read.
    static func attached() -> [CGDirectDisplayID]? {
        var displays = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(UInt32(displays.count), &displays, &count) == .success else { return nil }
        return displays.prefix(Int(count)).filter {
            CGDisplayVendorNumber($0) == vendor && CGDisplayModelNumber($0) == model
        }
    }

    static func isAttached() -> Bool? { attached().map { !$0.isEmpty } }

    /// Signals only this account's copy of Apple's agent.
    static func signalAgents(_ signal: Int32) {
        var pids = [pid_t](repeating: 0, count: Int(max(proc_listallpids(nil, 0), 0)) + 64)
        let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.stride))
        for pid in pids.prefix(Int(max(count, 0))) where pid > 1 {
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
                  info.pbi_uid == getuid() else { continue }
            var path = [CChar](repeating: 0, count: 4096)
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0,
                  String(cString: path) == agentPath else { continue }
            _ = kill(pid, signal)
        }
    }

    static func remove(isAttached: () -> Bool? = SharingDisplay.isAttached,
                       signal: (Int32) -> Void = SharingDisplay.signalAgents,
                       wait: (TimeInterval) -> Void = {
                           RunLoop.current.run(until: Date().addingTimeInterval($0))
                       }) -> Bool {
        if isAttached() == false { return true }
        for attempt in [SIGTERM, SIGKILL] {
            signal(attempt)
            for _ in 0..<10 {
                wait(0.1)
                if isAttached() == false {
                    // Let WindowServer finish the display change before logout.
                    wait(0.25)
                    return true
                }
            }
        }
        return false
    }
}

/// Publishes where this account's pointer is while Screen Sharing shows it.
///
/// Apple's server reports the pointer only when a viewer connects, not when an
/// app in this account, such as a macro, moves it. The report is a small
/// user-owned file next to the readiness report. It holds only a position and
/// exists only while the Screen Sharing display is attached.
final class PointerReporter {
    static let recordSize = 64
    private let path: String
    private var descriptor: Int32 = -1
    private var lastRecord = ""
    private var lastWrite = Date.distantPast

    init(path: String = "\(ReadinessReporter.directory)/pointer-\(getuid())") {
        self.path = path
        // A report left by an earlier session is out of date.
        unlink(path)
    }

    /// Position inside the shared desktop, then the desktop's size, padded so
    /// that every write replaces the whole record.
    static func record(pointer: CGPoint, displays: [CGRect]) -> String? {
        guard let first = displays.first else { return nil }
        let desktop = displays.dropFirst().reduce(first) { $0.union($1) }
        guard desktop.width > 0, desktop.height > 0 else { return nil }
        let x = min(max(pointer.x - desktop.minX, 0), desktop.width - 1)
        let y = min(max(pointer.y - desktop.minY, 0), desktop.height - 1)
        let text = "\(Int(x)) \(Int(y)) \(Int(desktop.width)) \(Int(desktop.height))"
        return text.padding(toLength: recordSize - 1, withPad: " ", startingAt: 0) + "\n"
    }

    /// Writes a changed position at once and an unchanged one every 2 seconds,
    /// so the viewer can tell a still pointer from a stopped agent.
    func publish(_ record: String?, now: Date = Date()) {
        guard let record else { return stop() }
        guard record != lastRecord || now.timeIntervalSince(lastWrite) >= 2 else { return }
        if descriptor < 0 {
            descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o644)
            guard descriptor >= 0 else { return }
        }
        let bytes = Array(record.utf8)
        guard pwrite(descriptor, bytes, bytes.count, 0) == bytes.count else { return stop() }
        lastRecord = record
        lastWrite = now
    }

    func stop() {
        guard descriptor >= 0 else { return }
        close(descriptor)
        descriptor = -1
        lastRecord = ""
        unlink(path)
    }
}

/// Closes regular user apps in this off-console session before kAEReallyLogOut
/// so stubborn apps (e.g. RobloxPlayer) cannot block or abort macOS logout.
/// Runs sequentially before loginwindow logout so WindowServer teardown never races.
func terminateUserAppsBeforeLogout() {
    let myPID = getpid()
    let protectedBundles: Set<String> = [
        "com.apple.finder",
        "com.apple.dock",
        "com.apple.loginwindow",
        "com.apple.systemuiserver",
    ]
    let targets = NSWorkspace.shared.runningApplications.filter { app in
        app.activationPolicy == .regular
            && app.processIdentifier != myPID
            && !app.isTerminated
            && !protectedBundles.contains(app.bundleIdentifier?.lowercased() ?? "")
    }
    guard !targets.isEmpty else { return }

    // Step 1: Ask every regular app to quit gracefully (up to 1.5s).
    // Together with the forced wait and settle below (2.25s total), this
    // stays inside rmacdp-logout's 28s acknowledgement window with the 25s
    // AppleScript timeout in makeLogoutScript().
    for app in targets {
        _ = app.terminate()
    }
    let gracefulDeadline = Date().addingTimeInterval(1.5)
    while Date() < gracefulDeadline, targets.contains(where: { !$0.isTerminated }) {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }

    // Step 2: Force-terminate any stubborn app that ignored quit (up to 0.5s).
    let stubborn = targets.filter { !$0.isTerminated }
    if !stubborn.isEmpty {
        for app in stubborn {
            _ = app.forceTerminate()
        }
        let forceDeadline = Date().addingTimeInterval(0.5)
        while Date() < forceDeadline, stubborn.contains(where: { !$0.isTerminated }) {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
        }
        // Brief settle so WindowServer cleans up force-closed surfaces before kAEReallyLogOut.
        Thread.sleep(forTimeInterval: 0.25)
    }
}

agent.onBeforeLogout = { terminateUserAppsBeforeLogout() }
agent.removeSharingDisplay = { SharingDisplay.remove() }
// The account can also sign out by itself, from its Apple menu or a shortcut.
// loginwindow waits for this app to quit, so the display is gone before then.
let powerOffObserver = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.willPowerOffNotification, object: nil, queue: nil) { _ in
    guard agent.isOffConsole else { return }
    if !SharingDisplay.remove() {
        NSLog("RmacDP logout: the Screen Sharing display is still attached")
    }
}
if let prewarmed = RemoteLogoutAgent.makeLogoutScript() {
    var compileErr: NSDictionary?
    _ = prewarmed.compileAndReturnError(&compileErr)
    agent.preparedLogoutScript = prewarmed
}
agent.refreshReadiness(force: true)

// Wake immediately (<5 ms) when rmacdp-logout writes a request file, instead
// of waiting up to 500 ms for the fallback poll timer.
var requestDirWatcher: DispatchSourceFileSystemObject?
let requestDirFD = open("/Library/Application Support/RmacDP", O_EVTONLY)
if requestDirFD >= 0 {
    let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: requestDirFD,
        eventMask: [.write, .rename, .extend, .attrib],
        queue: .main
    )
    source.setEventHandler {
        agent.poll()
    }
    source.setCancelHandler {
        close(requestDirFD)
    }
    source.resume()
    requestDirWatcher = source
}

// Follow the pointer only while a viewer's display is attached. The display
// list is read twice a second, with the poll, and the position 20 times.
let pointerReporter = PointerReporter()
var sharedDisplays: [CGRect] = []
let pointerTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
    guard !sharedDisplays.isEmpty, let pointer = CGEvent(source: nil)?.location else {
        return pointerReporter.publish(nil)
    }
    pointerReporter.publish(PointerReporter.record(pointer: pointer, displays: sharedDisplays))
}
pointerTimer.tolerance = 0.02

// Reuse the existing poll. A virtual login may become a direct login later.
let timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
    agent.poll()
    sharedDisplays = agent.isOffConsole ? (SharingDisplay.attached() ?? []).map(CGDisplayBounds) : []
    consent.offerSetup(readiness: agent.lastReadiness ?? .unknown)
}
timer.tolerance = 0.1
agent.poll()
withExtendedLifetime(requestDirWatcher) {
    app.run()
}
