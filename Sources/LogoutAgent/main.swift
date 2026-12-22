import AppKit
import Darwin

// Runs inside the second account and never opens the viewer. The app, bundle
// and launch argument keep their first names, so setup replaces an older agent
// instead of adding another one. This agent never signs the account out.
guard CommandLine.arguments.dropFirst().first == "--logout-agent", getuid() != 0 else { exit(0) }

// BEGIN agent-files
enum AgentFiles {
    /// Only root can write here.
    static let support = "/Library/Application Support/RmacDP"
    /// Every account can add files here, but can only replace its own.
    static let shared = "\(support)/acks"

    /// Reads a small regular file that `owner` alone can write. Anything else,
    /// including a link or a pipe, is refused.
    static func read(_ path: String, owner: uid_t, limit: Int = 128) -> String? {
        let descriptor = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        defer { close(descriptor) }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == owner, info.st_mode & 0o022 == 0,
              info.st_size > 0, info.st_size <= limit else { return nil }
        var bytes = [UInt8](repeating: 0, count: limit)
        let count = Darwin.read(descriptor, &bytes, limit)
        guard count > 0 else { return nil }
        return String(decoding: bytes.prefix(count), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
// END agent-files

func isOffConsole() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (session["kCGSSessionOnConsoleKey"] as? Bool) == false
}

/// Removes this account's Screen Sharing virtual display before the
/// account signs out.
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
                    // Let WindowServer finish the display change before the session ends.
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
/// user-owned file in the shared folder the installer creates. It holds only a position and
/// exists only while the Screen Sharing display is attached.
final class PointerReporter {
    static let recordSize = 64
    private let path: String
    private var descriptor: Int32 = -1
    private var lastRecord = ""
    private var lastWrite = Date.distantPast

    init(path: String = "\(AgentFiles.shared)/pointer-\(getuid())") {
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

/// Closes regular user apps in this account, except the ones macOS itself runs.
/// Returns how many are still open.
func closeUserApps(graceful: TimeInterval = 5, forced: TimeInterval = 2) -> Int {
    let protectedBundles: Set<String> = [
        "com.apple.finder",
        "com.apple.dock",
        "com.apple.loginwindow",
        "com.apple.systemuiserver",
    ]
    let targets = NSWorkspace.shared.runningApplications.filter { app in
        app.activationPolicy == .regular
            && app.processIdentifier != getpid()
            && !app.isTerminated
            && !protectedBundles.contains(app.bundleIdentifier?.lowercased() ?? "")
    }
    func open() -> [NSRunningApplication] { targets.filter { !$0.isTerminated } }
    func wait(_ seconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline, !open().isEmpty {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
        }
    }
    targets.forEach { _ = $0.terminate() }
    wait(graceful)
    open().forEach { _ = $0.forceTerminate() }
    wait(forced)
    return open().count
}

// BEGIN close-apps-watcher
/// Closes this account's apps when the account that set RmacDP up asks for it.
///
/// Any account can put a file in the shared folder, so the request must belong
/// to the account the installer recorded in a file only root can write.
final class CloseAppsWatcher {
    private let requestPath: String
    private let answerPath: String
    private let controllerPath: String
    private let controllerOwner: uid_t
    private let offConsole: () -> Bool
    private let closeApps: () -> Int
    private var lastNonce: String?
    private var busy = false

    init(uid: uid_t = getuid(), shared: String = AgentFiles.shared, support: String = AgentFiles.support,
         controllerOwner: uid_t = 0, offConsole: @escaping () -> Bool, closeApps: @escaping () -> Int) {
        requestPath = "\(shared)/close-apps-\(uid)"
        answerPath = "\(shared)/close-apps-answer-\(uid)"
        controllerPath = "\(support)/controller-\(uid)"
        self.controllerOwner = controllerOwner
        self.offConsole = offConsole
        self.closeApps = closeApps
    }

    /// The nonce of a valid request that hasn't been handled yet.
    func pendingRequest(now: Date = Date()) -> String? {
        guard let controller = AgentFiles.read(controllerPath, owner: controllerOwner).flatMap({ uid_t($0) }),
              let request = AgentFiles.read(requestPath, owner: controller) else { return nil }
        let parts = request.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2, UUID(uuidString: String(parts[0])) != nil,
              let sent = TimeInterval(parts[1]), String(parts[0]) != lastNonce else { return nil }
        // An old request must not close apps at a later sign-in.
        let age = now.timeIntervalSince1970 - sent
        return age >= -1 && age <= 30 ? String(parts[0]) : nil
    }

    func check() {
        // Waiting for apps runs the run loop, which can call this again.
        guard !busy, let nonce = pendingRequest(), offConsole() else { return }
        busy = true
        defer { busy = false }
        lastNonce = nonce
        let remaining = closeApps()
        do {
            try "\(nonce):\(remaining)\n".write(toFile: answerPath, atomically: true, encoding: .utf8)
        } catch {
            NSLog("RmacDP agent: could not answer the close request (code %ld)", (error as NSError).code)
        }
    }
}
// END close-apps-watcher

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

// Reports that agents from earlier versions left behind.
for name in ["readiness", "logout-ack"] { unlink("\(AgentFiles.shared)/\(name)-\(getuid())") }

// The account can sign out by itself, from its Apple menu or a shortcut.
// loginwindow waits for this app to quit, so the display is gone before then.
let powerOffObserver = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.willPowerOffNotification, object: nil, queue: nil) { _ in
    guard isOffConsole() else { return }
    if !SharingDisplay.remove() {
        NSLog("RmacDP agent: the Screen Sharing display is still attached")
    }
}

let closeAppsWatcher = CloseAppsWatcher(offConsole: isOffConsole, closeApps: { closeUserApps() })
var requestSource: DispatchSourceFileSystemObject?
let sharedFolder = open(AgentFiles.shared, O_EVTONLY | O_CLOEXEC)
if sharedFolder >= 0 {
    let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: sharedFolder, eventMask: .write, queue: .main)
    source.setEventHandler { closeAppsWatcher.check() }
    source.resume()
    requestSource = source
}

// The display list is read once a second. The pointer is read 20 times a
// second, and only while a viewer's display is attached.
let pointerReporter = PointerReporter()
var sharedDisplays: [CGRect] = []
var pointerTimer: Timer?
let displayTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    sharedDisplays = isOffConsole() ? (SharingDisplay.attached() ?? []).map(CGDisplayBounds) : []
    if sharedDisplays.isEmpty {
        pointerTimer?.invalidate()
        pointerTimer = nil
        pointerReporter.stop()
    } else if pointerTimer == nil {
        let timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            guard let pointer = CGEvent(source: nil)?.location else { return pointerReporter.stop() }
            pointerReporter.publish(PointerReporter.record(pointer: pointer, displays: sharedDisplays))
        }
        timer.tolerance = 0.02
        pointerTimer = timer
    }
}
displayTimer.tolerance = 0.2
closeAppsWatcher.check()
withExtendedLifetime((requestSource, powerOffObserver)) { app.run() }
