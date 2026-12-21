import AppKit
import Security
import WebKit
import OSLog

#if RMACDP_EXPERIMENTAL
// BEGIN experimental-display-request
/// Pure validation and launch-query construction for the experimental virtual
/// displays. It depends on Foundation only, so the offline Swift test can
/// compile this marked block on its own.
enum ExperimentalDisplayRequest {
    /// The exact display requests the experimental path accepts. An entry is
    /// "WIDTHxHEIGHT@N", where N is the 1-based display number; only 1x scale
    /// is supported.
    static let supportedSizes: Set<String> = [
        "1280x720@1", "1366x768@1", "1600x900@1", "1920x1080@1",
    ]

    /// A nonempty request that cannot be applied as a whole.
    enum ValidationError: LocalizedError, Equatable {
        case unsupported([String])

        var errorDescription: String? {
            switch self {
            case .unsupported(let requested):
                return "The virtual display request “\(requested.joined(separator: ", "))” is not supported. Choose Automatic, or one or two of 1280x720, 1366x768, 1600x900 or 1920x1080."
            }
        }
    }

    /// Validates what main.swift built. Empty means automatic sizing; anything
    /// else must be one or two supported entries. An unsupported entry rejects
    /// the whole request instead of applying half of it.
    static func validate(_ requested: [String]) throws -> [String]? {
        guard !requested.isEmpty else { return nil }
        guard requested.count <= 2,
              requested.allSatisfy({ supportedSizes.contains($0) }) else {
            throw ValidationError.unsupported(requested)
        }
        return requested
    }

    /// Appends the display query to the standard viewer query. An automatic
    /// request leaves it untouched; a second display also marks the page as
    /// dual so it installs the display-report handler.
    static func queryItems(base: [URLQueryItem], request: [String]?) -> [URLQueryItem] {
        var items = base
        guard let request, let first = request.first else { return items }
        items.append(URLQueryItem(name: "ardResolution", value: first))
        if request.count == 2 {
            items.append(URLQueryItem(name: "ardSecondDisplay", value: request[1]))
            items.append(URLQueryItem(name: "rmacdpDual", value: "1"))
        }
        return items
    }

    static func isDual(_ request: [String]?) -> Bool {
        request?.count == 2
    }

    /// The pixel size of a single fixed request, or nil for automatic or dual.
    /// Used to decide whether the fixed-resolution guards apply.
    static func singleFixedSize(_ request: [String]?) -> (width: Int, height: Int)? {
        guard let request, request.count == 1 else { return nil }
        let components = request[0].split(separator: "@")
        guard components.count == 2, components[1] == "1" else { return nil }
        let size = components[0].split(separator: "x")
        guard size.count == 2,
              let width = Int(size[0]), let height = Int(size[1]),
              width > 0, height > 0 else { return nil }
        return (width, height)
    }
}
// END experimental-display-request
#endif

#if RMACDP_EXPERIMENTAL
// BEGIN launch-quality-default
/// Launch quality for the experimental viewer. A Standard (ordinary virtual
/// login) session with one fixed 1920x1080@1 display starts at "thousands"
/// (16-bit color) to cut rendering cost; every other request keeps the
/// ordinary "adaptive" default. This only seeds the page's initial quality
/// preset: the in-session quality slider can still switch live, and High
/// Performance ignores it.
enum LaunchQualityDefault {
    static let standard = "adaptive"
    static let reduced = "thousands"

    /// The initial ardQuality value for a validated display request. An empty
    /// request is automatic sizing, and two entries are a dual request; both
    /// keep the standard default.
    static func quality(for request: [String]?) -> String {
        guard let size = ExperimentalDisplayRequest.singleFixedSize(request),
              size.width == 1920, size.height == 1080 else { return standard }
        return reduced
    }

    /// Replaces the base ardQuality value in place for a qualifying request.
    /// Anything else gets the base items back untouched. The base query always
    /// carries ardQuality, so no duplicate parameter is ever appended.
    static func queryItems(base: [URLQueryItem], request: [String]?,
                           preferThousands: Bool = false) -> [URLQueryItem] {
        let quality = preferThousands ? reduced : quality(for: request)
        guard quality != standard else { return base }
        return base.map { item in
            item.name == "ardQuality"
                ? URLQueryItem(name: item.name, value: quality) : item
        }
    }
}
// END launch-quality-default
#endif

#if RMACDP_EXPERIMENTAL
// BEGIN fixed-resolution-lock
/// For a fixed-size request the username field is pinned to the target
/// account. Typing the console account there (or anything else) is undone:
/// signing the viewer in as the console user is exactly what could re-mode the
/// panel the person is looking at. The script is inert unless the URL carries
/// an ardResolution request.
enum FixedResolutionLock {
    static func script(username: String, consoleUserName: String) -> String {
        """
        (() => {
            const target = \(jsonLiteral(username));
            const consoleName = \(jsonLiteral(consoleUserName));
            const params = new URLSearchParams(window.location.search);
            if (!params.get('ardResolution')) return;
            const enforce = (input) => {
                const value = (input.value || '').trim();
                if (!value || value.toLowerCase() === consoleName.toLowerCase()) {
                    input.value = target;
                }
            };
            const lock = () => {
                const input = document.getElementById('noVNC_username_input');
                if (!input) return false;
                input.readOnly = true;
                input.setAttribute('aria-readonly', 'true');
                enforce(input);
                input.addEventListener('input', () => enforce(input), true);
                input.addEventListener('change', () => enforce(input), true);
                return true;
            };
            if (!lock()) {
                const observer = new MutationObserver(() => {
                    if (lock()) observer.disconnect();
                });
                observer.observe(document.documentElement, { subtree: true, childList: true });
            }
        })();
        """
    }

    private static func jsonLiteral(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode(value),
              let literal = String(data: data, encoding: .utf8) else { return "\"\"" }
        return literal
    }
}
// END fixed-resolution-lock
#endif

// BEGIN remote-pointer-report
/// The pointer position the logout agent publishes from inside the account.
struct RemotePointerReport: Equatable {
    let x, y, width, height: Int

    static let directory = "/Library/Application Support/RmacDP/acks"

    /// Accepts only four plain numbers that fit together.
    static func parse(_ text: String) -> Self? {
        let values = text.split(whereSeparator: { $0 == " " || $0 == "\n" }).map { Int($0) }
        guard values.count == 4, let x = values[0], let y = values[1],
              let width = values[2], let height = values[3],
              (1...16384).contains(width), (1...16384).contains(height),
              (0..<width).contains(x), (0..<height).contains(y) else { return nil }
        return Self(x: x, y: y, width: width, height: height)
    }

    /// Any account can write in this directory, so the file must be a regular
    /// one owned by the viewed account. The agent refreshes it every 2 seconds.
    static func read(uid: uid_t, directory: String = directory, now: Date = Date()) -> Self? {
        let descriptor = open("\(directory)/pointer-\(uid)", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        defer { close(descriptor) }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == uid,
              abs(now.timeIntervalSince1970 - Double(info.st_mtimespec.tv_sec)) < 6 else { return nil }
        var bytes = [UInt8](repeating: 0, count: 64)
        let count = pread(descriptor, &bytes, bytes.count, 0)
        guard count == bytes.count else { return nil }
        return parse(String(decoding: bytes, as: UTF8.self))
    }
}
// END remote-pointer-report

#if RMACDP_EXPERIMENTAL
// BEGIN pause-video-titlebar
/// Geometry and state rules for the Pause Video titlebar accessory.
///
/// `NSTitlebarAccessoryViewController` lays its view out from the root view's
/// frame, so the container must be wide enough for the widest button state
/// before the accessory is installed. "Resume Video" is wider than
/// "Pause Video"; measuring both keeps the toggle from being clipped.
enum PauseVideoTitlebar {
    static let pauseTitle = "Pause Video"
    static let resumeTitle = "Resume Video"
    static let leadingInset: CGFloat = 4
    static let trailingInset: CGFloat = 8
    static let height: CGFloat = 24
    /// Keeps the accessory from collapsing on an empty titlebar and gives the
    /// button a stable hit target across states.
    static let minimumWidth: CGFloat = 128

    /// The narrowest container that shows every measured button state with
    /// both insets intact.
    static func containerWidth(buttonWidths: [CGFloat]) -> CGFloat {
        let widest = buttonWidths.max() ?? 0
        return max(minimumWidth, ceil(widest + leadingInset + trailingInset))
    }

    /// For buttons with a fixed set of titles. Four wide containers would
    /// push the buttons over the window title at smaller sizes.
    static func compactWidth(buttonWidths: [CGFloat]) -> CGFloat {
        ceil((buttonWidths.max() ?? 0) + leadingInset + trailingInset)
    }

    /// Applies the shared button geometry to its container. The button keeps
    /// its intrinsic width; the container only has to be at least as wide.
    static func install(button: NSButton, in container: NSView) {
        button.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(button)
        NSLayoutConstraint.activate([
            button.leadingAnchor.constraint(greaterThanOrEqualTo: container.leadingAnchor,
                                            constant: leadingInset),
            button.trailingAnchor.constraint(equalTo: container.trailingAnchor,
                                             constant: -trailingInset),
            button.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])
    }

    /// What one asynchronous page answer means for the button.
    enum Confirmation {
        case paused, resumed, rejected
    }

    /// Folds a page answer into a button state. A stopped viewer, a dropped
    /// connection, or a refused page call always wins over a stale "paused":
    /// the button may never claim a state the page does not have, and a
    /// reconnect starts from the page's fresh unpaused state.
    static func confirmation(requested: Bool, pageConfirmed: Bool,
                             connectionUp: Bool, stopped: Bool) -> Confirmation {
        guard !stopped, connectionUp, pageConfirmed else { return .rejected }
        return requested ? .paused : .resumed
    }

    /// Whether every proof this session needs is in: a first frame, the
    /// second display in dual mode, and the requested size in fixed mode.
    /// Pause stays unavailable until then, so it can never suspend a
    /// verification deadline indefinitely.
    static func proofsComplete(frameSeen: Bool, dualMode: Bool, dualVerified: Bool,
                               fixedMode: Bool, fixedVerified: Bool) -> Bool {
        guard frameSeen else { return false }
        if dualMode && !dualVerified { return false }
        if fixedMode && !fixedVerified { return false }
        return true
    }

    /// Button availability. Resume is always offered while connected and
    /// paused; Pause waits for every required proof. A paused viewer whose
    /// connection dropped is reset before this runs, so it never offers a
    /// resume into nothing.
    static func buttonEnabled(stopped: Bool, connectionUp: Bool, paused: Bool,
                              frameSeen: Bool, dualMode: Bool, dualVerified: Bool,
                              fixedMode: Bool, fixedVerified: Bool) -> Bool {
        guard !stopped, connectionUp else { return false }
        if paused { return true }
        return proofsComplete(frameSeen: frameSeen, dualMode: dualMode,
                              dualVerified: dualVerified, fixedMode: fixedMode,
                              fixedVerified: fixedVerified)
    }
}
// END pause-video-titlebar
#endif

#if RMACDP_EXPERIMENTAL
// BEGIN webkit-suspension-policy
/// How the experimental viewer keeps WebKit from suspending the remote desktop
/// page while its window is hidden or minimized.
///
/// The public `WKPreferences.inactiveSchedulingPolicy = .none` (macOS 14+) is
/// preferred: it means "no special scheduling behavior; keep running normally
/// when inactive" without touching page visibility. Older systems can only be
/// served by private WKPreferences setters, and each one is applied only after
/// its real Objective-C encoding proves a single BOOL argument. Nothing here
/// changes input, Pause Video, or document visibility.
enum WebKitSuspensionMitigation {
    enum Strategy: Equatable {
        /// Public WKPreferences.inactiveSchedulingPolicy = .none.
        case inactiveSchedulingPolicy
        /// Private WKPreferences BOOL setters on systems before macOS 14.
        case privatePreferences
        /// Neither path is provably safe; leave WebKit's defaults alone.
        case unavailable
    }

    /// Private WKPreferences setters used only when the public policy is
    /// unavailable. They disable page-visibility process suppression and
    /// hidden-page DOM timer throttling.
    static let privateSelectors = [
        "_setPageVisibilityBasedProcessSuppressionEnabled:",
        "_setHiddenPageDOMTimerThrottlingEnabled:",
        "_setHiddenPageDOMTimerThrottlingAutoIncreases:",
    ]

    /// Chooses the mitigation. The public policy wins whenever it exists; the
    /// private path needs at least one real setter.
    static func strategy(publicPolicyAvailable: Bool,
                         privateSetterAvailable: Bool) -> Strategy {
        if publicPolicyAvailable { return .inactiveSchedulingPolicy }
        return privateSetterAvailable ? .privatePreferences : .unavailable
    }

    /// True only for a void method taking `self`, `_cmd`, and one BOOL.
    ///
    /// Objective-C type encodings carry numeric frame offsets, so real WebKit
    /// setters look like `v20@0:8B16` rather than `v@:B`. The whole encoding
    /// is parsed: a suffix check would accept nothing real, and a prefix check
    /// alone would accept a non-BOOL argument.
    static func isBoolSetterEncoding(_ encoding: String) -> Bool {
        var rest = Substring(encoding)
        func consume(_ expected: Character) -> Bool {
            guard rest.first == expected else { return false }
            rest.removeFirst()
            return true
        }
        func skipOffsets() {
            while let first = rest.first, first >= "0", first <= "9" {
                rest.removeFirst()
            }
        }
        guard consume("v") else { return false }
        skipOffsets()
        guard consume("@") else { return false }
        skipOffsets()
        guard consume(":") else { return false }
        skipOffsets()
        guard let argument = rest.first, argument == "B" || argument == "c" else {
            return false
        }
        rest.removeFirst()
        skipOffsets()
        return rest.isEmpty
    }
}
// END webkit-suspension-policy
#endif

#if RMACDP_EXPERIMENTAL
/// Routes the fixed-resolution observer's messages back to its viewer.
/// Kept as a separate handler so the existing framebuffer/dual message path
/// (and its offline deadline tests) is untouched.
private final class FixedResolutionReporter: NSObject, WKScriptMessageHandler {
    weak var owner: DesktopViewer?

    init(owner: DesktopViewer) {
        self.owner = owner
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        owner?.handleFixedResolutionReport(message.body)
    }
}
#endif

#if RMACDP_EXPERIMENTAL
// MARK: - Session progress
final class SessionProgressView: NSView {
    private let heading = NSTextField(labelWithString: "")
    private let detail = NSTextField(wrappingLabelWithString: "")
    private let spinner = NSProgressIndicator()
    private let symbol = NSImageView()
    private let button = NSButton(title: "", target: nil, action: nil)
    private var action: (() -> Void)?

    init() {
        super.init(frame: .zero)
        isHidden = true
        heading.font = .systemFont(ofSize: 23, weight: .semibold)
        heading.lineBreakMode = .byTruncatingMiddle
        heading.alignment = .center
        detail.font = .systemFont(ofSize: 14)
        detail.textColor = .secondaryLabelColor
        detail.alignment = .center
        symbol.contentTintColor = .controlAccentColor
        symbol.symbolConfiguration = .init(pointSize: 38, weight: .medium)
        spinner.style = .spinning
        spinner.controlSize = .small
        button.target = self
        button.action = #selector(performAction)
        // Anchor the text itself to the icon's axis regardless of account length.
        let row = NSView()
        for view in [spinner, heading] {
            view.translatesAutoresizingMaskIntoConstraints = false
            row.addSubview(view)
        }
        let stack = NSStackView(views: [symbol, row, detail, button])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 13
        stack.setCustomSpacing(22, after: detail)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, constant: -40),
            detail.widthAnchor.constraint(equalToConstant: 350),
            row.widthAnchor.constraint(equalTo: detail.widthAnchor),
            heading.centerXAnchor.constraint(equalTo: row.centerXAnchor),
            heading.topAnchor.constraint(equalTo: row.topAnchor),
            heading.bottomAnchor.constraint(equalTo: row.bottomAnchor),
            spinner.centerYAnchor.constraint(equalTo: heading.centerYAnchor),
            spinner.trailingAnchor.constraint(equalTo: heading.leadingAnchor, constant: -10),
            spinner.leadingAnchor.constraint(greaterThanOrEqualTo: row.leadingAnchor),
            spinner.widthAnchor.constraint(equalToConstant: 16)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.windowBackgroundColor.setFill()
        dirtyRect.fill()
    }
    @objc private func performAction() { action?() }
    func show(in parent: NSView, title: String, message: String, signingOut: Bool = false,
              buttonTitle: String? = nil, action: (() -> Void)? = nil) {
        if superview !== parent {
            frame = parent.bounds
            autoresizingMask = [.width, .height]
            parent.addSubview(self)
        }
        parent.window?.makeFirstResponder(nil)
        symbol.image = NSImage(systemSymbolName: signingOut ? "rectangle.portrait.and.arrow.right" : "desktopcomputer",
                               accessibilityDescription: nil)
        heading.stringValue = title
        detail.stringValue = message
        button.title = buttonTitle ?? ""
        button.isHidden = buttonTitle == nil
        self.action = action
        isHidden = false
        spinner.startAnimation(nil)
    }
    func hide() {
        isHidden = true
        spinner.stopAnimation(nil)
        action = nil
    }
}
#endif

/// One monotonic timestamp per milestone. No polling, user data or frame history.
final class SignInTiming {
    enum Stage: String {
        case account, relayLaunch, webKitReady, probe, recheck, relayReady, pageLoad, pageReady, connected, picture
    }
    private let start = DispatchTime.now().uptimeNanoseconds
    private var marks: [(Stage, Int)] = []
    private var finished = false

    func mark(_ stage: Stage) {
        guard !finished, !marks.contains(where: { $0.0 == stage }) else { return }
        let elapsed = Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        marks.append((stage, elapsed))
        if stage == .picture { finished = true }
    }

    var summary: String {
        marks.map { "\($0.0.rawValue)=\($0.1)" }.joined(separator: " ")
    }
}

/// Embeds the noVNC/ARD client for one remote account.
/// All viewer state belongs to the main thread. A startup failure goes to the
/// completion handler. Later failures go to onFailure once, without a retry.
final class DesktopViewer: NSObject, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    enum StartupError: LocalizedError {
        case missingRuntime, missingResources, failed, relayTimeout, relayStopped, invalidPort, checkTimeout

        var errorDescription: String? {
            switch self {
            case .missingRuntime: return "The embedded viewer requires Node.js."
            case .missingResources: return "The embedded viewer files are missing. Rebuild RmacDP."
            case .failed: return "The embedded viewer could not start."
            case .relayTimeout: return "The local viewer relay didn’t start within 5 seconds. Try connecting again."
            case .relayStopped: return "The local viewer relay stopped before the desktop opened."
            case .invalidPort: return "The local viewer relay returned an invalid port."
            case .checkTimeout: return "The account and display checks didn’t finish within 45 seconds. No desktop was opened."
            }
        }
    }

#if RMACDP_EXPERIMENTAL
    /// A fixed-resolution launch refused at the last moment. Carries the
    /// user-facing reason so it can be shown instead of a generic failure.
    struct FixedResolutionError: LocalizedError {
        let message: String

        var errorDescription: String? { message }
    }
#endif

    private static let messageName = "framebuffer"
    /// Longest wait for the relay to publish its port.
    private static let startupTimeout: TimeInterval = 5
    private static let startupCheckTimeout: TimeInterval = 45
    /// Longest wait for the first frame after noVNC reports a live session.
    /// It starts only when the remote desktop connects, so time spent signing
    /// in or at the credentials prompt is never counted against the viewer.
#if RMACDP_EXPERIMENTAL
    private static let firstFrameTimeout: TimeInterval = 45
#else
    private static let firstFrameTimeout: TimeInterval = 20
#endif
    /// Extra time after the first-frame deadline before failing. A frame
    /// message posted just before the deadline can still be queued on the
    /// main queue behind its timer.
    private static let firstFrameRecheckDelay: TimeInterval = 0.5
    /// Longest wait for noVNC to finish an active connect. Time spent at the
    /// credentials or server-verification prompt is excluded: those wait for
    /// the user, not for the server.
    private static let connectingTimeout: TimeInterval = 20
    /// Longest wait for a requested logout chord to be forwarded. The request
    /// fails closed when it expires; it is never retried.
    private static let logoutForwardTimeout: TimeInterval = 2
    private static let maxResponseBytes = 32
    private static let maxDiagnostics = 8
#if RMACDP_EXPERIMENTAL
    private static let dualMessageName = "dualDisplays"
    /// Longest wait, after the remote desktop connects, for both a real first
    /// frame and the second display. It is independent of the first-frame
    /// deadline: a frame alone never cancels it.
    private static let dualDisplayTimeout: TimeInterval = 20
    private static let fixedMessageName = "fixedResolution"
    /// Longest wait for a fresh frame at the requested single fixed size.
    /// Exceeding it is an explicit failure, never a silent fallback.
    private static let fixedResolutionTimeout: TimeInterval = 45
#endif

    /// The same pipes and child serve both preparation and the session.
    @MainActor final class Relay {
        let process = Process()
        let input = Pipe()
        let output = Pipe()
        let errorOutput = Pipe()
        let token: String? = {
            var bytes = [UInt8](repeating: 0, count: 24)
            guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
                return nil
            }
            return bytes.map { String(format: "%02x", $0) }.joined()
        }()
        private(set) var preparedPort: UInt16?

        func configure(port: UInt16, gated: Bool) throws {
            guard let token, !token.isEmpty else { throw StartupError.failed }
            guard let node = DesktopViewer.findNodeExecutable() else { throw StartupError.missingRuntime }
            guard let script = Bundle.main.url(forResource: "viewer-relay", withExtension: "mjs") else {
                throw StartupError.missingResources
            }
            process.executableURL = URL(fileURLWithPath: node)
            process.arguments = [script.path, String(port)] + (gated ? ["--prepare"] : [])
            var env = ProcessInfo.processInfo.environment
            env["RMACDP_RELAY_TOKEN"] = token
            process.environment = env
            process.standardInput = input
            process.standardOutput = output
            process.standardError = errorOutput
            if gated {
                try process.run()
                preparedPort = port
            }
        }
    }

    private let relay: Relay
    private var process: Process { relay.process }
    private var input: Pipe { relay.input }
    private var output: Pipe { relay.output }
    private var errorOutput: Pipe { relay.errorOutput }
    private let logger = Logger(subsystem: "local.rmacdp.app", category: "viewer")
    private let window: NSWindow
    private let webView: WKWebView
    private var expectedURL: URL?
    /// Account this viewer connects to. Set before start(relayPort:).
    var targetAccount: String = ""
    private var response = Data()
    private var stopped = false
    private var startupCompletion: ((Result<Void, Error>) -> Void)?
    private var startupSettled = false
    private var startupDeadline: DispatchWorkItem?
    private var relayReady = false
    private var firstFrameDeadline: DispatchWorkItem?
    private var firstFrameRecheck: DispatchWorkItem?
    private var connectingDeadline: DispatchWorkItem?
    /// noVNC's visual state, as reported by the injected observer.
    private enum ConnectionPhase: String {
        case connecting, connected, disconnecting, disconnected, reconnecting
    }
    private var connectionPhase: ConnectionPhase = .disconnected {
        didSet { refreshSessionProgress() }
    }
    private var waitingForUser = false {
        didSet { refreshSessionProgress() }
    }
    private func refreshSessionProgress() {
#if RMACDP_EXPERIMENTAL
        guard !stopped, let parent = window.contentView else { return }
        if waitingForUser || connectionPhase == .disconnected || connectionPhase == .disconnecting ||
            (connectionPhase == .connected && frameSeen) {
            sessionProgress.hide()
            return
        }
        let title = connectionPhase == .connected ? "Opening desktop" :
            (connectionPhase == .reconnecting ? "Reconnecting" : "Signing in")
        sessionProgress.show(in: parent, title: "\(title) · \(targetAccount)",
            message: connectionPhase == .connected ? "Connected. Waiting for the first picture…" :
                "Starting the Screen Sharing session…")
#endif
    }
#if RMACDP_EXPERIMENTAL
    private let sessionProgress = SessionProgressView()
#endif
    /// Bumped whenever the phase or a waiting dialog changes. Deadlines capture
    /// it, so one armed for an earlier connection can never fire against a
    /// later one.
    private var connectionEpoch = 0
    private var connectionUp = false {
        didSet {
            if connectionUp { timing?.mark(.connected) }
            // A dropped connection can never deliver the logout chord: settle
            // any pending request now instead of waiting for its deadline.
            if !connectionUp { finishLogout(false) }
#if RMACDP_EXPERIMENTAL
            if connectionUp { applyInputLock() }
            if connectionUp { startPointerFeed() } else { stopPointerFeed() }
            // A dropped (or re-established) connection invalidates any pause
            // claim: the page starts each connection unpaused.
            if !connectionUp { resetManualVideoPause() } else { updatePauseVideoButton() }
#endif
        }
    }
    private var frameSeen = false {
        didSet {
#if RMACDP_EXPERIMENTAL
            // The first frame is one of the proofs Pause waits for.
            if frameSeen != oldValue {
                updatePauseVideoButton()
                refreshSessionProgress()
                if frameSeen {
                    if let timing {
                        timing.mark(.picture)
                        logger.notice("Sign-in ms from Connect: \(timing.summary, privacy: .public)")
                        self.timing = nil
                    }
                    onFirstPicture?()
                }
            }
#endif
        }
    }
    private var failureReported = false
    private var closeReported = false
    private var stderrBytes = 0
    private var diagnostics: [String] = []
#if RMACDP_EXPERIMENTAL
    private var dualMode = false
    private var dualHandlerInstalled = false
    private var dualVerified = false {
        didSet { if dualVerified != oldValue { updatePauseVideoButton() } }
    }
    private var dualDeadline: DispatchWorkItem?
    private var dualRecheck: DispatchWorkItem?
    /// Bumped on every arm/cancel so a timer that already fired can never
    /// clear or judge a newer deadline.
    private var dualDeadlineGeneration = 0
    private var remotePixelSize: (width: Int, height: Int)?
    private var fixedMode = false
    private var fixedExpectedSize: (width: Int, height: Int)?
    private var fixedVerified = false {
        didSet { if fixedVerified != oldValue { updatePauseVideoButton() } }
    }
    private var fixedDeadline: DispatchWorkItem?
    private var fixedRecheck: DispatchWorkItem?
    private var fixedDeadlineGeneration = 0
    private var fixedHandlerInstalled = false
    private var fixedReporter: FixedResolutionReporter?
    /// A non-nil string refuses the launch; checked in show() immediately
    /// before the page loads.
    var fixedResolutionProblem: (() async -> String?)?
    var onFirstPicture: (() -> Void)?
    private var startupFailure: Error?
#endif
    var onClose: (() -> Void)?
    /// Main's close policy. When set, `windowShouldClose` hands the decision to
    /// it and returns false; main requests any logout and then stops the
    /// viewer. The handler is cleared before it runs so the closure cannot
    /// keep the viewer alive or be invoked twice.
    var onRequestClose: (() -> Void)?
    /// Called on the main thread at most once when an already-started viewer
    /// fails. The string is safe to show to the user.
    var onFailure: ((String) -> Void)?
    /// True once a logout chord has been requested. A second request is
    /// answered with false instead of sending the chord twice.
    private var logoutRequested = false
    /// The pending request's completion. Delivery, refusal, disconnect,
    /// timeout, and teardown all take it and call it exactly once.
    private var logoutCompletion: ((Bool) -> Void)?
    private var logoutDeadline: DispatchWorkItem?
#if RMACDP_EXPERIMENTAL
    /// Experimental display requests, set by main before `start`. Empty keeps
    /// automatic sizing; one entry asks for that display; two entries ask for
    /// a second display. Each entry must be one of the supported sizes.
    var experimentalResolutions: [String] = []
    /// The request validated once in `start`. nil means automatic sizing.
    private var experimentalRequest: [String]?
    /// Prevents App Nap / timer coalescing from delaying forwarded macro input
    /// while the viewer window is occluded or unfocused.
    private var latencyActivity: NSObjectProtocol?
    private var manualVideoPaused = false
    private var pauseVideoButton: NSButton?
    private var pasteClipboardButton: NSButton?
    private var viewOnlyButton: NSButton?
    private var pointerFeed: Timer?
    /// Blocks this viewer's mouse and keyboard so a click can't interrupt a
    /// macro running in the other account. Remembered across sessions.
    private var inputLocked = UserDefaults.standard.bool(forKey: "viewOnlyInput")

    private var disconnectTitlebarButton: NSButton?
    private var lastSyncedPasteboardCount = -1
    var preferThousands = false
    var autoSyncClipboard = false
    var onFocusChanged: ((Bool) -> Void)?
    /// Bumped by every pause request, reset, and disconnect. An asynchronous
    /// page answer only applies when it belongs to the newest request.
    private var pauseToggleGeneration = 0
#endif

    init(username: String, password: String? = nil, relay: Relay? = nil) {
        self.relay = relay ?? Relay()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        if let json = try? JSONEncoder().encode(username),
           let literal = String(data: json, encoding: .utf8) {
            configuration.userContentController.addUserScript(WKUserScript(
                source: """
                    const nameInput = document.getElementById('noVNC_username_input');
                    if (nameInput && !nameInput.value) nameInput.value = \(literal);
                    """,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true
            ))
        }
#if RMACDP_EXPERIMENTAL
        // Keep WebContent unthrottled while the viewer window is occluded so
        // forwarded RFB macro input stays low-latency even in the background.
        Self.disableBackgroundThrottling(on: configuration.preferences)
        // Pins the username field for fixed requests; inert otherwise.
        configuration.userContentController.addUserScript(WKUserScript(
            source: FixedResolutionLock.script(username: username,
                                               consoleUserName: NSUserName()),
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
#endif
#if !RMACDP_EXPERIMENTAL
        configuration.userContentController.addUserScript(WKUserScript(
            source: "if (window.location.protocol === 'http:') void import(new URL('/remote-clicker.js', window.location.href).href);",
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
#endif
#if RMACDP_EXPERIMENTAL
        // Hide the legacy noVNC sidebar tab so it never blocks the remote screen,
        // and automatically switch from Observe to Control mode once connected
        // (preserving ardEmbeddedMode URL flags).
        configuration.userContentController.addUserScript(WKUserScript(
            source: """
                (() => {
                  const style = document.createElement('style');
                  style.textContent = `
                    #noVNC_control_bar_anchor, #noVNC_control_bar_handle { display: none !important; }
                    html, body, #noVNC_container { background: #141416 !important; }
                  `;
                  document.head.appendChild(style);

                  let enabledForConnection = false;
                  const enableControl = () => {
                    const connected = document.documentElement.classList.contains('noVNC_connected');
                    if (!connected) { enabledForConnection = false; return; }
                    if (enabledForConnection) return;
                    const shared = document.getElementById('noVNC_setting_shared');
                    if (shared && !shared.disabled) {
                      enabledForConnection = true;
                      if (!shared.checked) {
                        shared.checked = true;
                        shared.dispatchEvent(new Event('change', { bubbles: true }));
                      }
                    }
                  };
                  const obs = new MutationObserver(() => {
                    enableControl();
                    setTimeout(enableControl, 150);
                    setTimeout(enableControl, 500);
                  });
                  obs.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'disabled'] });
                  enableControl();
                })();
                """,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
#endif
        webView = WKWebView(frame: .zero, configuration: configuration)
#if RMACDP_EXPERIMENTAL
        Self.disableWindowOcclusionDetection(on: webView)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1152, height: 648),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.minSize = NSSize(width: 640, height: 360)
        window.contentAspectRatio = NSSize(width: 16, height: 9)
#else
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 650),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
#endif
        super.init()
#if RMACDP_EXPERIMENTAL
        installCredentials(username: username, password: password)
        latencyActivity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Keep remote desktop input responsive while occluded"
        )
#endif
        window.title = "RmacDP — \(username)"
        window.isReleasedWhenClosed = false
#if RMACDP_EXPERIMENTAL
        let container = NSView(frame: window.contentRect(forFrameRect: window.frame))
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)
        window.contentView = container
#else
        window.contentView = webView
#endif
        window.delegate = self
#if RMACDP_EXPERIMENTAL
        if !window.setFrameUsingName("RmacDPExperimentalViewer") {
            window.center()
        }
        window.setFrameAutosaveName("RmacDPExperimentalViewer")
        if let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            var frame = window.frame
            frame.size.width = min(frame.size.width, visible.width)
            frame.size.height = min(frame.size.height, visible.height)
            frame.origin.x = max(visible.minX, min(frame.origin.x, visible.maxX - frame.size.width))
            frame.origin.y = max(visible.minY, min(frame.origin.y, visible.maxY - frame.size.height))
            window.setFrame(frame, display: false)
        }
        installPauseVideoAccessory()
#endif
        webView.navigationDelegate = self
        // WKWebView takes its own configuration at init, so everything added
        // after the web view exists must go through webView.configuration.
        webView.configuration.userContentController.add(self, name: Self.messageName)
        webView.configuration.userContentController.addUserScript(WKUserScript(source: """
            // BEGIN first-frame-observer
            (() => {
                let connected = false;
                let remoteSeen = false;
                let display = null;
                // Last non-null Display object, and the frame count that
                // belongs to an earlier connection on it. Both let a
                // reconnect on the same object ignore old frames while still
                // recognising a frame that raced ahead of the connected class.
                let knownDisplay = null;
                let baseline = 0;
                let previous = '';

                const canvas = () => document.querySelector('#noVNC_container canvas');
                // noVNC's visual states, from the classes its UI sets on
                // <html>. Only "connecting" is an active connect.
                const phase = () => {
                    const root = document.documentElement.classList;
                    if (root.contains('noVNC_connected')) return 'connected';
                    if (root.contains('noVNC_connecting')) return 'connecting';
                    if (root.contains('noVNC_reconnecting')) return 'reconnecting';
                    if (root.contains('noVNC_disconnecting')) return 'disconnecting';
                    return 'disconnected';
                };
                // Open dialogs wait for the user, so they suspend any connect
                // bound. Both ids are the ones noVNC's UI opens.
                const dialogOpen = () => ['noVNC_credentials_dlg', 'noVNC_verify_server_dlg']
                    .some((id) => {
                        const dialog = document.getElementById(id);
                        return dialog !== null && dialog.classList.contains('noVNC_open');
                    });
                const currentDisplay = () => {
                    const target = canvas();
                    return target && target._noVNCDisplay ? target._noVNCDisplay : null;
                };
                const publish = () => {
                    const target = canvas();
                    const width = target ? (target.width | 0) : 0;
                    const height = target ? (target.height | 0) : 0;
                    const state = phase();
                    const dialog = dialogOpen();
                    // One message per observed transition, never per frame.
                    const signature = state + ':' + (dialog ? '1' : '0') + ':'
                        + (remoteSeen ? '1' : '0') + ':' + width + 'x' + height;
                    if (signature === previous) return;
                    previous = signature;
                    window.webkit.messageHandlers.framebuffer.postMessage({
                        connected: connected, frame: remoteSeen, phase: state,
                        dialog: dialog, width: width, height: height
                    });
                    const fixed = window.webkit.messageHandlers.fixedResolution;
                    if (fixed) {
                        fixed.postMessage({
                            connected: connected, frame: remoteSeen, phase: state,
                            dialog: dialog, width: width, height: height
                        });
                    }
                };
                const attach = () => {
                    const next = currentDisplay();
                    if (next === display) return;
                    if (display) {
                        display.onremoteupdate = null;
                        baseline = display._remotePixelFrames;
                    }
                    display = next;
                    if (!display) return;
                    if (display !== knownDisplay) {
                        knownDisplay = display;
                        baseline = 0;
                    }
                    // A Display created for this connection may already have
                    // drawn before the observer ran.
                    if (connected && display._remotePixelFrames > baseline) {
                        remoteSeen = true;
                    }
                    display.onremoteupdate = () => {
                        if (!connected || display !== next) return;
                        remoteSeen = true;
                        publish();
                    };
                };
                const inspect = () => {
                    attach();
                    const nowConnected =
                        document.documentElement.classList.contains('noVNC_connected');
                    if (nowConnected !== connected) {
                        if (nowConnected) {
                            // The first frame can arrive before the class
                            // flips; count anything drawn since the previous
                            // connection instead of waiting for another one.
                            remoteSeen = display !== null
                                && display._remotePixelFrames > baseline;
                        } else {
                            baseline = display ? display._remotePixelFrames : baseline;
                            remoteSeen = false;
                        }
                        connected = nowConnected;
                        previous = '';
                    }
                    publish();
                };
                new MutationObserver(inspect).observe(document.documentElement, {
                    subtree: true, childList: true, attributes: true,
                    attributeFilter: ['class', 'width', 'height']
                });
                inspect();
            })();
            // END first-frame-observer
            """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
    }

    static func findNodeExecutable() -> String? {
        let fm = FileManager.default
        if let bundled = Bundle.main.url(forAuxiliaryExecutable: "node"),
           fm.isExecutableFile(atPath: bundled.path) { return bundled.path }
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/opt/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.fnm/current/bin/node",
            "\(home)/.asdf/shims/node",
        ]
        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") where !dir.isEmpty {
                candidates.append(String(dir) + "/node")
            }
        }
        if let found = candidates.first(where: { fm.isExecutableFile(atPath: $0) }) {
            return found
        }
        let nvmRoot = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
            for version in versions.sorted().reversed() {
                let path = "\(nvmRoot)/\(version)/bin/node"
                if fm.isExecutableFile(atPath: path) {
                    return path
                }
            }
        }
        return nil
    }

    var timing: SignInTiming?

#if RMACDP_EXPERIMENTAL
    func installCredentials(username: String, password: String?) {
        // Auto-submit credentials once when a password was entered in the launcher.
        if let password, !password.isEmpty,
           let userJson = try? JSONEncoder().encode(username),
           let userLit = String(data: userJson, encoding: .utf8),
           let passJson = try? JSONEncoder().encode(password),
           let passLit = String(data: passJson, encoding: .utf8) {
            webView.configuration.userContentController.addUserScript(WKUserScript(
                source: """
                    (() => {
                      let submitted = false;
                      const trySubmit = () => {
                        if (submitted) return;
                        const dlg = document.getElementById('noVNC_credentials_dlg');
                        const u = document.getElementById('noVNC_username_input');
                        const p = document.getElementById('noVNC_password_input');
                        const btn = document.getElementById('noVNC_credentials_button');
                        if (!dlg || !p || !btn || !dlg.classList.contains('noVNC_open')) return;
                        submitted = true;
                        if (u) u.value = \(userLit);
                        p.value = \(passLit);
                        setTimeout(() => btn.click(), 50);
                      };
                      const obs = new MutationObserver(trySubmit);
                      obs.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'] });
                      trySubmit();
                    })();
                    """,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true
            ))
        }
    }

    /// Preload only the real viewer. No credentials, page navigation, or
    /// listening socket until the post-probe account check authorizes start.
    static func prepare(username: String, relayPort: UInt16, timing: SignInTiming) throws -> DesktopViewer {
        let relay = Relay()
        try relay.configure(port: relayPort, gated: true)
        timing.mark(.relayLaunch)
        let viewer = DesktopViewer(username: username, relay: relay)
        viewer.timing = timing
        viewer.webView.evaluateJavaScript("void 0") { [weak viewer] _, error in
            if error == nil { viewer?.timing?.mark(.webKitReady) }
        }
        return viewer
    }
#endif

    func start(relayPort: UInt16,
               completion: @escaping (Result<Void, Error>) -> Void) throws {
        guard !stopped else { throw StartupError.failed }
#if RMACDP_EXPERIMENTAL
        // A nonempty request that cannot be applied is a startup error, never
        // a silent fallback to automatic sizing: that would ignore what the
        // user picked. stop() releases every hook before the error surfaces.
        do {
            experimentalRequest = try ExperimentalDisplayRequest.validate(experimentalResolutions)
        } catch {
            stop()
            throw error
        }
#endif
        startupCompletion = completion
        if relay.preparedPort == nil {
            do { try relay.configure(port: relayPort, gated: false) }
            catch { stop(); throw error }
        } else if relay.preparedPort != relayPort || !process.isRunning {
            stop()
            throw StartupError.relayStopped
        }
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                guard let self, !self.stopped, !self.startupSettled, !self.relayReady else { return }
                self.response.append(data)
                if data.isEmpty || self.response.count > Self.maxResponseBytes {
                    self.output.fileHandleForReading.readabilityHandler = nil
                    self.abort(data.isEmpty ? "relay-closed" : "relay-handshake",
                               message: "The embedded viewer stopped unexpectedly.")
                    return
                }
                guard self.response.contains(10) else { return }
                self.output.fileHandleForReading.readabilityHandler = nil
                let text = String(decoding: self.response, as: UTF8.self)
                guard let port = UInt16(text.trimmingCharacters(in: .whitespacesAndNewlines)), port > 0 else {
                    self.abort("relay-bad-port", message: StartupError.failed.localizedDescription)
                    return
                }
                self.timing?.mark(.relayReady)
                self.relayReady = true
                self.startupDeadline?.cancel()
                self.startupDeadline = nil
                Task { @MainActor in
                    guard !self.stopped, !self.startupSettled else { return }
                    if await self.show(port: port) {
                        self.finishStartup(.success(()))
                    } else if !self.stopped {
                        self.abort("viewer-start", message: StartupError.failed.localizedDescription)
                    }
                }
            }
        }
        // Drain stderr so a dying relay can never block on a full pipe, but
        // keep only a bounded byte count; relay output may contain paths.
        errorOutput.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let count = handle.availableData.count
            guard count > 0 else { return }
            DispatchQueue.main.async { self?.countStderr(count) }
        }
        process.terminationHandler = { [weak self] finished in
            let status = finished.terminationStatus
            DispatchQueue.main.async {
                guard let self, !self.stopped else { return }
                if !self.startupSettled {
                    self.abort("relay-exit", message: StartupError.failed.localizedDescription)
                } else {
                    self.logger.error("Relay exited with status \(status, privacy: .public) after \(self.stderrBytes, privacy: .public) stderr bytes")
                    self.abort("relay-exit", message: "The embedded viewer stopped unexpectedly.")
                }
            }
        }
        let deadline = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped, !self.startupSettled, !self.relayReady else { return }
            self.abort("startup-timeout", message: StartupError.failed.localizedDescription)
        }
        startupDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.startupTimeout, execute: deadline)
        do {
            if relay.preparedPort != nil {
                let writer = input.fileHandleForWriting
                guard fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw StartupError.failed }
                try writer.write(contentsOf: Data([1]))
            } else {
                try process.run()
            }
        } catch {
            // Nothing has been shown yet; release every hook before rethrowing
            // so a failed start cannot leave a half-wired viewer behind.
            output.fileHandleForReading.readabilityHandler = nil
            errorOutput.fileHandleForReading.readabilityHandler = nil
            process.terminationHandler = nil
            stop()
            throw error
        }
    }

    /// True when this user owns the physical display, so the account being
    /// connected to is off-console and a display size request cannot resize
    /// the panel the user is looking at.
    private static var runningUserIsOnConsole: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) ?? false
    }

    private func show(port: UInt16) async -> Bool {
        var address = URLComponents()
        address.scheme = "http"
        address.host = "127.0.0.1"
        address.port = Int(port)
        address.path = "/ard.html"
        // Standard-quality virtual login in Observe mode, unchanged.
        var queryItems = [
            URLQueryItem(name: "relayToken", value: relay.token),
            URLQueryItem(name: "autoconnect", value: "true"),
            URLQueryItem(name: "ardSessionType", value: "virtual"),
            URLQueryItem(name: "ardQuality", value: "adaptive"),
            URLQueryItem(name: "resize", value: "scale"),
            URLQueryItem(name: "ardControlMode", value: "0"),
            URLQueryItem(name: "view_only", value: "true"),
            URLQueryItem(name: "showArdClipboard", value: "false"),
            URLQueryItem(name: "showArdScreenLock", value: "false"),
        ]
        // No ardResolution request here on purpose. Asking for 1920x1080@1 made
        // macOS re-mode the console's Retina panel on every connect: the screen
        // blacked out, came back at a non-integer scale (blurry), and nothing
        // restored the previous mode afterwards. The viewer scales whatever the
        // host is already running instead of resizing it.
#if RMACDP_EXPERIMENTAL
        queryItems = ExperimentalDisplayRequest.queryItems(base: queryItems,
                                                           request: experimentalRequest)
        // A single fixed 1920x1080 Standard login starts at thousands (16-bit
        // color) to cut rendering cost. This only seeds the page's quality
        // preset: the in-session slider can still switch quality live.
        queryItems = LaunchQualityDefault.queryItems(base: queryItems,
                                                     request: experimentalRequest,
                                                     preferThousands: preferThousands)
        // Start locked instead of leaving a gap before the first page call.
        if inputLocked { queryItems.append(URLQueryItem(name: "inputLocked", value: "true")) }
#endif
        address.queryItems = queryItems
        guard let url = address.url else { return false }
#if RMACDP_EXPERIMENTAL
        configureDualMode(ExperimentalDisplayRequest.isDual(experimentalRequest))
        configureFixedMode(ExperimentalDisplayRequest.singleFixedSize(experimentalRequest))
        // Last-moment recheck, immediately before the page loads. The probe
        // and relay startup can take seconds; if the console owner or the
        // target's login changed, refuse instead of loading.
        if fixedMode {
            guard let fixedResolutionProblem else { return false }
            // A valid port ends the relay handshake. Session evidence can take
            // longer than that handshake, particularly after launchctl exit 125.
            let deadline = DispatchWorkItem { [weak self] in
                guard let self, !self.stopped, !self.startupSettled else { return }
                self.abort("startup-check-timeout", message: StartupError.checkTimeout.localizedDescription)
            }
            startupDeadline = deadline
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.startupCheckTimeout, execute: deadline)
            if let problem = await fixedResolutionProblem() {
                startupFailure = FixedResolutionError(message: problem)
                return false
            }
        }
        guard !stopped, !startupSettled else { return false }
        if let parent = window.contentView {
            sessionProgress.show(in: parent, title: "Connecting · \(targetAccount)",
                                 message: "Starting Screen Sharing…")
        }
#endif
        expectedURL = url
        window.center()
        timing?.mark(.pageLoad)
        window.makeKeyAndOrderFront(nil)
        webView.load(URLRequest(url: url))
        return true
    }

    private func finishStartup(_ result: Result<Void, Error>) {
        guard !startupSettled else { return }
        startupSettled = true
        startupDeadline?.cancel()
        startupDeadline = nil
        let completion = startupCompletion
        startupCompletion = nil
        completion?(result)
    }

    /// Single exit point for failures. Before startup settles the caller gets
    /// the startup completion failure; afterwards `onFailure` fires once.
    private func abort(_ diagnostic: String, message: String) {
        guard !stopped else { return }
        note(diagnostic)
        if !startupSettled {
            logger.error("Viewer startup failed at \(diagnostic, privacy: .public)")
            let reason: StartupError
            switch diagnostic {
            case "startup-timeout": reason = .relayTimeout
            case "startup-check-timeout": reason = .checkTimeout
            case "relay-closed", "relay-exit": reason = .relayStopped
            case "relay-handshake", "relay-bad-port": reason = .invalidPort
            default: reason = .failed
            }
#if RMACDP_EXPERIMENTAL
            let failure = startupFailure ?? reason
            startupFailure = nil
            finishStartup(.failure(failure))
#else
            finishStartup(.failure(reason))
#endif
            stop()
            return
        }
        guard !failureReported else { return }
        failureReported = true
        logger.error("Viewer failed after stages \(self.diagnostics.joined(separator: ","), privacy: .public)")
        stop()
        let handler = onFailure
        onFailure = nil
        handler?(message)
    }

    /// Appends one fixed token to a bounded trail. Never pass account names,
    /// URLs, or relay output here; only static identifiers.
    private func note(_ token: String) {
        if diagnostics.count == Self.maxDiagnostics { diagnostics.removeFirst() }
        diagnostics.append(token)
        logger.debug("Viewer stage \(token, privacy: .public)")
    }

    private func countStderr(_ count: Int) {
        stderrBytes = min(stderrBytes + count, 65_536)
    }

    private func armFirstFrameDeadline() {
        cancelFirstFrameDeadline()
        let epoch = connectionEpoch
        let deadline = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped, self.connectionEpoch == epoch,
                  self.connectionUp, !self.frameSeen else { return }
            // A frame message may already be queued on the main queue behind
            // this timer; recheck briefly before failing.
            let recheck = DispatchWorkItem { [weak self] in
                guard let self, !self.stopped, self.connectionEpoch == epoch,
                      self.connectionUp, !self.frameSeen else { return }
                self.abort("first-frame-timeout",
                           message: "The remote desktop connected but no picture arrived.")
            }
            self.firstFrameRecheck = recheck
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstFrameRecheckDelay,
                                          execute: recheck)
        }
        firstFrameDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstFrameTimeout, execute: deadline)
    }

    private func cancelFirstFrameDeadline() {
        firstFrameDeadline?.cancel()
        firstFrameDeadline = nil
        firstFrameRecheck?.cancel()
        firstFrameRecheck = nil
    }

    /// Tracks the noVNC phase. Only an active connect with no dialog waiting
    /// on the user is bounded; disconnected, reconnecting and dialog states
    /// are left alone so sign-in and manual retries can take as long as they
    /// need.
    private func apply(phase: ConnectionPhase, dialog: Bool) {
        guard phase != connectionPhase || dialog != waitingForUser else {
            // A page that starts disconnected can already be showing an
            // error or a manual Connect prompt behind the initial overlay.
            if phase == .disconnected { refreshSessionProgress() }
            return
        }
        connectionPhase = phase
        waitingForUser = dialog
        connectionEpoch += 1
#if RMACDP_EXPERIMENTAL
        // Only a live connection can verify a second display. Leaving the
        // connected phase clears earlier evidence so a stale report cannot
        // verify the next session.
        if phase != .connected {
            resetDualVerification()
        }
#endif
        if phase == .connecting && !dialog {
            armConnectingDeadline()
        } else {
            cancelConnectingDeadline()
        }
    }

    private func armConnectingDeadline() {
        cancelConnectingDeadline()
        let epoch = connectionEpoch
        let deadline = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped, self.connectionEpoch == epoch,
                  self.connectionPhase == .connecting, !self.waitingForUser else { return }
            self.abort("connecting-timeout",
                       message: "The remote desktop did not finish connecting.")
        }
        connectingDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.connectingTimeout, execute: deadline)
    }

    private func cancelConnectingDeadline() {
        connectingDeadline?.cancel()
        connectingDeadline = nil
    }

#if RMACDP_EXPERIMENTAL
    /// Installs the dual-display report handler. The page posts
    /// `{valid, count}` from the main frame; the handler is removed at stop.
    private func configureDualMode(_ enabled: Bool) {
        dualMode = enabled
        guard enabled, !dualHandlerInstalled else { return }
        webView.configuration.userContentController.add(self, name: Self.dualMessageName)
        dualHandlerInstalled = true
    }

    /// Consumes one `{valid, count}` report. A report that arrives before the
    /// connected message is kept for that connection; a disconnect clears it,
    /// so evidence from an earlier session can never verify a later one.
    private func handleDualDisplays(_ body: Any) {
        guard dualMode, let body = body as? [String: Any] else { return }
        let valid = (body["valid"] as? NSNumber)?.boolValue
            ?? (body["valid"] as? Bool) ?? false
        let count = (body["count"] as? NSNumber)?.intValue
            ?? (body["count"] as? Int) ?? 0
        // Positive proof only: the page's list must be authoritative and hold
        // exactly the two displays the request asked for. A valid report with
        // one display (or more than two) is not the requested layout.
        dualVerified = valid && count == 2
        dualCheckpoint()
    }

    /// Re-evaluates the dual state after a report, a frame, or a connection
    /// change. Success needs both proofs; anything less keeps the independent
    /// deadline armed, and a loss after success arms a fresh one.
    private func dualCheckpoint() {
        guard dualMode, connectionUp else { return }
        if dualVerified && frameSeen {
            cancelDualDeadline()
            logger.notice("Dual display verified")
        } else if dualDeadline == nil {
            armDualDeadline()
        }
        refreshDualSubtitle()
    }

    /// The dual deadline starts when the connection comes up and is never
    /// cancelled by a frame, unlike the first-frame deadline.
    private func armDualDeadline() {
        guard dualMode, connectionUp else { return }
        cancelDualDeadline()
        dualDeadlineGeneration += 1
        let generation = dualDeadlineGeneration
        let epoch = connectionEpoch
        let deadline = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped,
                  self.dualDeadlineGeneration == generation else { return }
            self.dualDeadline = nil
            guard self.connectionUp else { return }
            guard self.connectionEpoch == epoch else {
                // A newer phase superseded this timer; judge the new one.
                self.dualCheckpoint()
                return
            }
            guard self.dualVerified && self.frameSeen else {
                // A report or frame may already be queued on the main queue
                // behind this timer; recheck briefly before failing.
                let recheck = DispatchWorkItem { [weak self] in
                    guard let self, !self.stopped,
                          self.dualDeadlineGeneration == generation,
                          self.connectionUp, self.connectionEpoch == epoch else { return }
                    guard self.dualVerified && self.frameSeen else {
                        self.abort("dual-display-timeout", message: self.dualTimeoutMessage)
                        return
                    }
                    self.refreshDualSubtitle()
                }
                self.dualRecheck = recheck
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstFrameRecheckDelay,
                                              execute: recheck)
                return
            }
            self.refreshDualSubtitle()
        }
        dualDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.dualDisplayTimeout, execute: deadline)
    }

    private func cancelDualDeadline() {
        dualDeadlineGeneration += 1
        dualDeadline?.cancel()
        dualDeadline = nil
        dualRecheck?.cancel()
        dualRecheck = nil
    }

    private func resetDualVerification() {
        guard dualMode else { return }
        dualVerified = false
        cancelDualDeadline()
        refreshDualSubtitle()
    }

    private var dualTimeoutMessage: String {
        if !frameSeen && !dualVerified {
            return "The remote desktop connected but no picture arrived and the second display did not appear. Disconnect and reconnect."
        }
        if !frameSeen {
            return "The remote desktop connected but no picture arrived. Disconnect and reconnect."
        }
        return "The second display was not detected. Disconnect and reconnect, or choose a single display."
    }

    private func refreshDualSubtitle() {
        guard dualMode, let size = remotePixelSize else { return }
        window.subtitle = dualSubtitle(for: "\(size.width) × \(size.height)")
    }

    private func dualSubtitle(for title: String) -> String {
        guard dualMode, dualVerified, frameSeen else { return "Remote display \(title)" }
        return "Remote display \(title) · second display verified"
    }

    /// Installs the fixed-size report handler for a single explicit request.
    /// The observer posts the same payload it sends for the first frame, so a
    /// report can never outlive the connection it describes.
    private func configureFixedMode(_ expected: (width: Int, height: Int)?) {
        fixedExpectedSize = expected
        fixedMode = expected != nil
        guard fixedMode, !fixedHandlerInstalled else { return }
        let reporter = FixedResolutionReporter(owner: self)
        webView.configuration.userContentController.add(reporter, name: Self.fixedMessageName)
        fixedReporter = reporter
        fixedHandlerInstalled = true
    }

    /// Consumes one observer report for a fixed-size launch. Success needs a
    /// connected session, a fresh remote frame, and exactly the requested
    /// pixel size. Anything else keeps the deadline armed; a persistent
    /// mismatch fails explicitly instead of accepting a different size.
    func handleFixedResolutionReport(_ body: Any) {
        guard fixedMode, !stopped, let body = body as? [String: Any] else { return }
        let connected = (body["connected"] as? NSNumber)?.boolValue
            ?? (body["connected"] as? Bool) ?? false
        let frame = (body["frame"] as? NSNumber)?.boolValue
            ?? (body["frame"] as? Bool) ?? false
        let width = (body["width"] as? NSNumber)?.intValue
            ?? (body["width"] as? Int) ?? 0
        let height = (body["height"] as? NSNumber)?.intValue
            ?? (body["height"] as? Int) ?? 0
        guard connected else {
            fixedVerified = false
            cancelFixedDeadline()
            return
        }
        guard let expected = fixedExpectedSize else { return }
        if frame && width == expected.width && height == expected.height {
            fixedVerified = true
            cancelFixedDeadline()
        } else {
            fixedVerified = false
            if fixedDeadline == nil { armFixedDeadline() }
        }
    }

    private func armFixedDeadline() {
        guard fixedMode, connectionUp else { return }
        cancelFixedDeadline()
        fixedDeadlineGeneration += 1
        let generation = fixedDeadlineGeneration
        let epoch = connectionEpoch
        let deadline = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped,
                  self.fixedDeadlineGeneration == generation else { return }
            self.fixedDeadline = nil
            guard self.connectionUp, self.connectionEpoch == epoch else { return }
            guard !self.fixedVerified else { return }
            let recheck = DispatchWorkItem { [weak self] in
                guard let self, !self.stopped,
                      self.fixedDeadlineGeneration == generation,
                      self.connectionUp, self.connectionEpoch == epoch else { return }
                guard !self.fixedVerified else { return }
                self.abort("fixed-resolution-mismatch", message: self.fixedTimeoutMessage)
            }
            self.fixedRecheck = recheck
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.firstFrameRecheckDelay,
                                          execute: recheck)
        }
        fixedDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.fixedResolutionTimeout, execute: deadline)
    }

    private func cancelFixedDeadline() {
        fixedDeadlineGeneration += 1
        fixedDeadline?.cancel()
        fixedDeadline = nil
        fixedRecheck?.cancel()
        fixedRecheck = nil
    }

    private var fixedTimeoutMessage: String {
        guard let expected = fixedExpectedSize else {
            return "The requested fixed picture size was not confirmed. Disconnect and reconnect."
        }
        let wanted = "\(expected.width) × \(expected.height)"
        if let size = remotePixelSize {
            return "The remote desktop did not provide a fresh \(wanted) picture. It reported \(size.width) × \(size.height). Disconnect and reconnect, or choose Automatic."
        }
        return "The remote desktop did not provide a fresh \(wanted) picture. Disconnect and reconnect, or choose Automatic."
    }
#endif

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, !stopped else { return }
#if RMACDP_EXPERIMENTAL
        if message.name == Self.dualMessageName {
            handleDualDisplays(message.body)
            return
        }
#endif
        guard message.name == Self.messageName,
              let body = message.body as? [String: Any] else { return }
        let connected = (body["connected"] as? NSNumber)?.boolValue
            ?? (body["connected"] as? Bool) ?? false
        let frame = (body["frame"] as? NSNumber)?.boolValue
            ?? (body["frame"] as? Bool) ?? false
        let width = (body["width"] as? NSNumber)?.intValue ?? (body["width"] as? Int) ?? 0
        let height = (body["height"] as? NSNumber)?.intValue ?? (body["height"] as? Int) ?? 0
        let phase = ConnectionPhase(rawValue: body["phase"] as? String ?? "")
            ?? (connected ? ConnectionPhase.connected : .disconnected)
        let dialog = (body["dialog"] as? NSNumber)?.boolValue
            ?? (body["dialog"] as? Bool) ?? false
        apply(phase: phase, dialog: dialog)
        guard connected else {
            connectionUp = false
            frameSeen = false
            cancelFirstFrameDeadline()
#if RMACDP_EXPERIMENTAL
            resetDualVerification()
#endif
            return
        }
        // A zero dimension is a layout placeholder, so it can never prove
        // that remote pixels were drawn.
        let hasSize = (1...16384).contains(width) && (1...16384).contains(height)
        let drewFrame = frame && hasSize
        if !connectionUp {
            connectionUp = true
            frameSeen = drewFrame
            if drewFrame {
                cancelFirstFrameDeadline()
            } else {
                armFirstFrameDeadline()
            }
#if RMACDP_EXPERIMENTAL
            dualCheckpoint()
#endif
        } else if drewFrame && !frameSeen {
            frameSeen = true
            cancelFirstFrameDeadline()
#if RMACDP_EXPERIMENTAL
            dualCheckpoint()
#endif
        }
        guard hasSize else { return }
#if RMACDP_EXPERIMENTAL
        remotePixelSize = (width, height)
#endif
        let title = "\(width) × \(height)"
#if RMACDP_EXPERIMENTAL
        window.subtitle = dualSubtitle(for: title)
#else
        window.subtitle = "Remote display \(title)"
#endif
        logger.notice("Remote framebuffer \(title, privacy: .public)")
    }

    func activate() {
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

#if RMACDP_EXPERIMENTAL
    private func installPauseVideoAccessory() {
        let button = NSButton(title: PauseVideoTitlebar.pauseTitle,
                              target: self,
                              action: #selector(toggleManualVideoPause))
        button.bezelStyle = .texturedRounded
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        button.imagePosition = .imageLeading
        button.isEnabled = false
        button.toolTip = "Pause or resume the remote picture. Background macro input stays active."
        button.setAccessibilityIdentifier("rmacdp.pauseVideo")
        button.setAccessibilityHelp("Pauses or resumes server video updates without disconnecting. Available while connected.")
        // Measure both titles with their symbols before fixing the container
        // size: NSTitlebarAccessoryViewController uses the root view's frame,
        // and "Resume Video" is wider than "Pause Video".
        let widths = [false, true].map { paused -> CGFloat in
            applyPauseVideoButtonContent(button, paused: paused)
            return button.intrinsicContentSize.width
        }
        let container = NSView(frame: NSRect(
            x: 0, y: 0,
            width: PauseVideoTitlebar.containerWidth(buttonWidths: widths),
            height: PauseVideoTitlebar.height))
        PauseVideoTitlebar.install(button: button, in: container)
        let accessory = NSTitlebarAccessoryViewController()
        accessory.view = container
        accessory.layoutAttribute = .trailing
        window.addTitlebarAccessoryViewController(accessory)
        pauseVideoButton = button
        updatePauseVideoButton()



        let pasteBtn = NSButton(title: "Paste", target: self, action: #selector(pasteClipboardToRemote))
        pasteBtn.bezelStyle = .texturedRounded
        pasteBtn.controlSize = .small
        pasteBtn.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        pasteBtn.image = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: "Paste")
        pasteBtn.imagePosition = .imageLeading
        pasteBtn.isEnabled = false
        pasteBtn.toolTip = "Send your Mac's clipboard to the remote desktop and press ⌘V."
        pasteBtn.setAccessibilityIdentifier("rmacdp.pasteClipboard")
        let pasteContainer = NSView(frame: NSRect(
            x: 0, y: 0,
            width: PauseVideoTitlebar.compactWidth(buttonWidths: [pasteBtn.intrinsicContentSize.width]),
            height: PauseVideoTitlebar.height))
        PauseVideoTitlebar.install(button: pasteBtn, in: pasteContainer)
        let pasteAccessory = NSTitlebarAccessoryViewController()
        pasteAccessory.view = pasteContainer
        pasteAccessory.layoutAttribute = .trailing
        window.addTitlebarAccessoryViewController(pasteAccessory)
        pasteClipboardButton = pasteBtn

        let lockBtn = NSButton(title: "", target: self, action: #selector(toggleInputLock))
        lockBtn.bezelStyle = .texturedRounded
        lockBtn.controlSize = .small
        lockBtn.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        lockBtn.imagePosition = .imageLeading
        lockBtn.toolTip = "View Only ignores your clicks, scrolling and typing in this window. The macro keeps running."
        lockBtn.setAccessibilityIdentifier("rmacdp.viewOnly")
        let lockWidths = [false, true].map { locked -> CGFloat in
            applyInputLockButtonContent(lockBtn, locked: locked)
            return lockBtn.intrinsicContentSize.width
        }
        applyInputLockButtonContent(lockBtn, locked: inputLocked)
        let lockContainer = NSView(frame: NSRect(
            x: 0, y: 0,
            width: PauseVideoTitlebar.compactWidth(buttonWidths: lockWidths),
            height: PauseVideoTitlebar.height))
        PauseVideoTitlebar.install(button: lockBtn, in: lockContainer)
        let lockAccessory = NSTitlebarAccessoryViewController()
        lockAccessory.view = lockContainer
        lockAccessory.layoutAttribute = .trailing
        window.addTitlebarAccessoryViewController(lockAccessory)
        viewOnlyButton = lockBtn

        let disconnectBtn = NSButton(title: "Disconnect", target: self, action: #selector(disconnectFromTitlebar))
        disconnectBtn.bezelStyle = .texturedRounded
        disconnectBtn.controlSize = .small
        disconnectBtn.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        disconnectBtn.image = NSImage(systemSymbolName: "power", accessibilityDescription: "Disconnect")
        disconnectBtn.imagePosition = .imageLeading
        disconnectBtn.contentTintColor = .systemRed
        disconnectBtn.toolTip = "Disconnect this viewer and log the remote account out."
        disconnectBtn.setAccessibilityIdentifier("rmacdp.disconnectViewer")
        let disconnectContainer = NSView(frame: NSRect(
            x: 0, y: 0,
            width: PauseVideoTitlebar.compactWidth(buttonWidths: [disconnectBtn.intrinsicContentSize.width]),
            height: PauseVideoTitlebar.height))
        PauseVideoTitlebar.install(button: disconnectBtn, in: disconnectContainer)
        let disconnectAccessory = NSTitlebarAccessoryViewController()
        disconnectAccessory.view = disconnectContainer
        disconnectAccessory.layoutAttribute = .trailing
        window.addTitlebarAccessoryViewController(disconnectAccessory)
        disconnectTitlebarButton = disconnectBtn
    }



    private func applyInputLockButtonContent(_ button: NSButton, locked: Bool) {
        let title = locked ? "Take Control" : "View Only"
        button.title = title
        button.image = NSImage(systemSymbolName: locked ? "cursorarrow" : "eye",
                               accessibilityDescription: title)
        button.contentTintColor = locked ? .systemOrange : nil
        button.setAccessibilityLabel(title)
    }

    @objc private func toggleInputLock() {
        inputLocked.toggle()
        UserDefaults.standard.set(inputLocked, forKey: "viewOnlyInput")
        if let button = viewOnlyButton { applyInputLockButtonContent(button, locked: inputLocked) }
        applyInputLock()
        updatePauseVideoButton()
    }

    /// Gives the page the current lock. Also sent on every connection.
    private func applyInputLock() {
        guard !stopped else { return }
        webView.evaluateJavaScript(
            "window.__rmacdpSetInputLocked && window.__rmacdpSetInputLocked(\(inputLocked));",
            completionHandler: nil)
    }

    /// Draws the pointer where the account's own agent says it is. Without a
    /// current report, the picture keeps the position the server last sent.
    private func startPointerFeed() {
        guard pointerFeed == nil, let uid = getpwnam(targetAccount)?.pointee.pw_uid else { return }
        var last: RemotePointerReport?
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
            guard let self, !self.stopped, self.frameSeen, !self.manualVideoPaused,
                  self.window.occlusionState.contains(.visible),
                  let report = RemotePointerReport.read(uid: uid), report != last else { return }
            last = report
            self.webView.evaluateJavaScript(
                "window.__rmacdpSetRemotePointer && window.__rmacdpSetRemotePointer(\(report.x), \(report.y), \(report.width), \(report.height));",
                completionHandler: nil)
        }
        timer.tolerance = 0.02
        RunLoop.main.add(timer, forMode: .common)
        pointerFeed = timer
    }

    private func stopPointerFeed() {
        pointerFeed?.invalidate()
        pointerFeed = nil
    }

    @objc private func disconnectFromTitlebar() {
        window.performClose(nil)
    }

    var acceptsViewerShortcuts: Bool {
        NSApp.isActive && window.isKeyWindow && connectionUp && !manualVideoPaused && !stopped
            && frameSeen && !waitingForUser && !inputLocked
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if autoSyncClipboard {
            syncLocalClipboardToRemote()
        }
        onFocusChanged?(acceptsViewerShortcuts)
    }

    func windowDidResignKey(_ notification: Notification) {
        onFocusChanged?(false)
    }

    private func syncLocalClipboardToRemote(force: Bool = false, completion: (() -> Void)? = nil) {
        guard !stopped, connectionUp else {
            completion?()
            return
        }
        let pb = NSPasteboard.general
        if !force && pb.changeCount == lastSyncedPasteboardCount {
            completion?()
            return
        }
        guard let text = pb.string(forType: .string), !text.isEmpty,
              let json = try? JSONEncoder().encode(text),
              let lit = String(data: json, encoding: .utf8) else {
            completion?()
            return
        }
        lastSyncedPasteboardCount = pb.changeCount
        webView.evaluateJavaScript(
            """
            (() => {
              const el = document.getElementById('noVNC_clipboard_text');
              if (!el) return false;
              el.value = \(lit);
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })();
            """
        ) { _, _ in
            completion?()
        }
    }

    @objc func pasteClipboardToRemote() {
        guard !stopped, connectionUp, !manualVideoPaused, !inputLocked else { return }
        syncLocalClipboardToRemote(force: true) { [weak self] in
            guard let self, !self.stopped, self.connectionUp else { return }
            // Brief delay so ARD delivers the clipboard packet before Cmd+V.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self, self.acceptsViewerShortcuts else { return }
                let cmdV = "[{\"kind\":\"key\",\"keysym\":65515,\"down\":true},{\"kind\":\"key\",\"keysym\":118,\"down\":true},{\"kind\":\"key\",\"keysym\":118,\"down\":false},{\"kind\":\"key\",\"keysym\":65515,\"down\":false}]"
                self.forwardForeignInputBatch(cmdV)
            }
        }
    }

    /// Sets the title, symbol, and accessibility label that belong to one pause
    /// state. Shared with the sizing measurement so the measured titles are the
    /// ones the button will actually show.
    private func applyPauseVideoButtonContent(_ button: NSButton, paused: Bool) {
        let title = paused ? PauseVideoTitlebar.resumeTitle : PauseVideoTitlebar.pauseTitle
        button.title = title
        button.image = NSImage(systemSymbolName: paused ? "play.fill" : "pause.fill",
                               accessibilityDescription: title)
        button.contentTintColor = paused ? .systemOrange : nil
        button.setAccessibilityLabel(title)
    }

    private func updatePauseVideoButton() {
        guard let button = pauseVideoButton else { return }
        button.isEnabled = PauseVideoTitlebar.buttonEnabled(
            stopped: stopped, connectionUp: connectionUp, paused: manualVideoPaused,
            frameSeen: frameSeen, dualMode: dualMode, dualVerified: dualVerified,
            fixedMode: fixedMode, fixedVerified: fixedVerified)
        applyPauseVideoButtonContent(button, paused: manualVideoPaused)

        pasteClipboardButton?.isEnabled = !stopped && connectionUp && !manualVideoPaused && !inputLocked
        disconnectTitlebarButton?.isEnabled = !stopped
        if window.isKeyWindow {
            onFocusChanged?(acceptsViewerShortcuts)
        }
    }

    /// Clears the local pause claim and invalidates any in-flight page answer.
    /// Called on disconnect, stop, and a refused page call so a reconnect
    /// always starts from the page's fresh unpaused state.
    private func resetManualVideoPause() {
        manualVideoPaused = false
        pauseToggleGeneration += 1
        updatePauseVideoButton()
    }

    @objc private func toggleManualVideoPause() {
        guard !stopped, connectionUp else { return }
        // The button is disabled until every proof is in, but the action can
        // still be invoked directly; Pause must never suspend verification.
        if !manualVideoPaused {
            guard PauseVideoTitlebar.proofsComplete(
                frameSeen: frameSeen, dualMode: dualMode, dualVerified: dualVerified,
                fixedMode: fixedMode, fixedVerified: fixedVerified) else { return }
        }
        let wantPaused = !manualVideoPaused
        pauseToggleGeneration += 1
        let generation = pauseToggleGeneration
        let flag = wantPaused ? "true" : "false"
        webView.evaluateJavaScript(
            "window.__rmacdpSetVideoPaused && window.__rmacdpSetVideoPaused(\(flag));"
        ) { [weak self] result, _ in
            guard let self, self.pauseToggleGeneration == generation else { return }
            switch PauseVideoTitlebar.confirmation(
                requested: wantPaused, pageConfirmed: (result as? Bool) == true,
                connectionUp: self.connectionUp, stopped: self.stopped) {
            case .rejected:
                // Disconnected, stopped, or the page refused: never show
                // Resume for a pause that is not in effect.
                self.resetManualVideoPause()
            case .paused, .resumed:
                self.manualVideoPaused = wantPaused
                self.webView.evaluateJavaScript(
                    "window.__rmacdpSetLocalViewOnly && window.__rmacdpSetLocalViewOnly(\(flag));",
                    completionHandler: nil
                )
                if !wantPaused {
                    if self.connectionUp && !self.frameSeen { self.armFirstFrameDeadline() }
                    self.dualCheckpoint()
                    if self.fixedMode && self.connectionUp && !self.fixedVerified {
                        self.armFixedDeadline()
                    }
                }
                // Pausing deliberately leaves any armed deadline alone: Pause
                // is only granted after every proof, so one still armed here
                // belongs to a display loss reported in the meantime.
                self.updatePauseVideoButton()
            }
        }
    }

    /// Invokes a private single-BOOL WebKit setter only if the selector exists
    /// and its full Objective-C encoding proves one BOOL argument.
    private static func invokeBoolSetter(_ name: String, value: Bool, on target: AnyObject,
                                         logger: Logger? = nil) {
        typealias BoolSetter = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let selector = Selector(name)
        guard target.responds(to: selector),
              let method = class_getInstanceMethod(type(of: target), selector),
              let encodingPtr = method_getTypeEncoding(method) else {
            logger?.warning("WebKit selector unavailable: \(name, privacy: .public)")
            return
        }
        let encoding = String(cString: encodingPtr)
        guard WebKitSuspensionMitigation.isBoolSetterEncoding(encoding) else {
            logger?.warning("WebKit selector \(name, privacy: .public) has unexpected encoding \(encoding, privacy: .public)")
            return
        }
        let fn = unsafeBitCast(method_getImplementation(method), to: BoolSetter.self)
        fn(target, selector, ObjCBool(value))
    }

    /// Opts this WKWebView out of window-occlusion detection so covering the
    /// viewer with another app never drops WebContent or its Networking
    /// (WebSocket) process into background throttling while forwarding input.
    private static func disableWindowOcclusionDetection(on webView: WKWebView) {
        invokeBoolSetter("_setWindowOcclusionDetectionEnabled:", value: false, on: webView)
    }

    /// Opts this WKWebView out of WebKit's page-visibility process suppression
    /// and hidden-page timer throttling. On macOS 14+ the public
    /// `inactiveSchedulingPolicy = .none` expresses exactly "keep running
    /// normally when inactive", so no private selector is needed. Older systems
    /// fall back to the private setters, each applied only after its real
    /// encoding validates. No timer, activity, or visibility override is
    /// involved, so Pause Video and input forwarding keep their behavior.
    private static func disableBackgroundThrottling(on preferences: WKPreferences) {
        let privateAvailable = WebKitSuspensionMitigation.privateSelectors.contains {
            class_getInstanceMethod(WKPreferences.self, Selector($0)) != nil
        }
        var publicAvailable = false
        if #available(macOS 14.0, *) { publicAvailable = true }
        switch WebKitSuspensionMitigation.strategy(
            publicPolicyAvailable: publicAvailable,
            privateSetterAvailable: privateAvailable) {
        case .inactiveSchedulingPolicy:
            if #available(macOS 14.0, *) {
                preferences.inactiveSchedulingPolicy = .none
            }
        case .privatePreferences:
            for name in WebKitSuspensionMitigation.privateSelectors {
                invokeBoolSetter(name, value: false, on: preferences)
            }
        case .unavailable:
            break
        }
    }

    /// Forwards a synthetic input event intercepted by ForeignInputShield into
    /// this viewer's RFB session. No-ops when stopped or disconnected.
    func forwardForeignInput(_ jsonPayload: String) {
        guard !stopped, connectionUp else { return }
        webView.evaluateJavaScript(
            "window.__rmacdpForwardForeignInput && window.__rmacdpForwardForeignInput(\(jsonPayload));",
            completionHandler: nil
        )
    }

    /// Forwards a batch of intercepted synthetic input events in a single
    /// WebKit IPC call to avoid main-thread contention during rapid clicking.
    func forwardForeignInputBatch(_ jsonArrayPayload: String) {
        guard !stopped, connectionUp else { return }
        webView.evaluateJavaScript(
            "window.__rmacdpForwardForeignInputBatch && window.__rmacdpForwardForeignInputBatch(\(jsonArrayPayload));",
            completionHandler: nil
        )
    }

#endif

    /// Sends a two-stage RFB logout sequence: first it proves the remote
    /// session belongs to `targetAccount`, then it forwards one
    /// Option+Shift+Command+Q chord. A mismatch sends nothing.
    ///
    /// Delivery is proven by the page's forwarded count, not by the send being
    /// queued. `completion` is called exactly once: true only when every event
    /// was forwarded while still connected; false on refusal, disconnect,
    /// identity mismatch, timeout, or teardown. The caller keeps the viewer
    /// alive until it fires.
    func requestLogoutShortcut(completion: @escaping (Bool) -> Void) {
        guard !logoutRequested else {
            completion(false)
            return
        }
        logoutRequested = true
        guard !stopped, connectionUp, !targetAccount.isEmpty else {
            completion(false)
            return
        }
        logoutCompletion = completion
        let deadline = DispatchWorkItem { [weak self] in
            self?.finishLogout(false)
        }
        logoutDeadline = deadline
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.logoutForwardTimeout,
                                      execute: deadline)
        // Read current UserInfo even when the info panel was never opened.
        webView.evaluateJavaScript(
            """
            window.__rmacdpLogoutUser?.()
            """
        ) { [weak self] result, error in
            guard let self, self.logoutCompletion != nil else { return }
            guard error == nil, !self.stopped, self.connectionUp else {
                self.finishLogout(false)
                return
            }
            guard LogoutDelivery.identityMatches(target: self.targetAccount,
                                                 remoteUser: result as? String) else {
                self.finishLogout(false)
                return
            }
            self.forwardLogoutShortcut()
        }
    }

    /// Forwards the one chord and accepts only the page's real forwarded count.
    private func forwardLogoutShortcut() {
        webView.evaluateJavaScript(
            "window.__rmacdpLogoutStillCurrent?.() && window.__rmacdpForwardForeignInputBatch(\(LogoutDelivery.payload));"
        ) { [weak self] result, error in
            guard let self, self.logoutCompletion != nil else { return }
            guard error == nil else {
                self.finishLogout(false)
                return
            }
            let forwarded = (result as? NSNumber)?.intValue ?? (result as? Int)
            self.finishLogout(LogoutDelivery.delivered(forwarded: forwarded,
                                                      connectionUp: self.connectionUp,
                                                      stopped: self.stopped))
        }
    }

    /// Settles the pending request once. The completion is removed before it
    /// is called, so a completion that stops the viewer cannot re-enter.
    private func finishLogout(_ delivered: Bool) {
        logoutDeadline?.cancel()
        logoutDeadline = nil
        guard let completion = logoutCompletion else { return }
        logoutCompletion = nil
        completion(delivered)
    }

// BEGIN logout-delivery-core
/// Pure rules for the one RFB logout chord. The delivery path and the offline
/// tests share these so the chord and its acceptance rules cannot drift.
enum LogoutDelivery {
    /// Option, Shift, Command, Q down, Q up, then the modifiers up: one chord,
    /// eight events, with no frontmost Command+Q stage and no second send.
    static let keyEvents: [(keysym: Int, down: Bool)] = [
        (65513, true), (65505, true), (65515, true),
        (113, true), (113, false),
        (65515, false), (65505, false), (65513, false),
    ]

    static var forwardedCount: Int { keyEvents.count }

    /// The exact JSON array accepted by the page's batch helper.
    static var payload: String {
        "[" + keyEvents.map {
            "{\"kind\":\"key\",\"keysym\":\($0.keysym),\"down\":\($0.down)}"
        }.joined(separator: ",") + "]"
    }

    /// The remote UserInfo name must be the account this viewer targets.
    /// Short names compare case-insensitively; an empty target, an empty or
    /// placeholder remote name, or any other account never matches.
    static func identityMatches(target: String, remoteUser: String?) -> Bool {
        let target = target.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let remote = (remoteUser ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !target.isEmpty, !remote.isEmpty else { return false }
        guard remote != "system administrator" else { return false }
        return remote == target
    }

    /// Delivery is proven by the forwarded count, not by the send being
    /// queued: every event must be forwarded, still connected, not stopped.
    static func delivered(forwarded: Int?, connectionUp: Bool, stopped: Bool) -> Bool {
        guard !stopped, connectionUp, let forwarded else { return false }
        return forwarded == forwardedCount
    }
}
// END logout-delivery-core

    /// Idempotent teardown. Safe before, during, or after startup, including
    /// when `start` threw before the relay ever ran.
    func stop() {
        guard !stopped else { return }
        stopped = true
#if RMACDP_EXPERIMENTAL
        stopPointerFeed()
        sessionProgress.hide()
        onFirstPicture = nil
#endif
        // The close policy and any pending logout cannot outlive the page:
        // release the handler and settle the request once, as a failure,
        // before the web view is torn down.
        onRequestClose = nil
        finishLogout(false)
        startupDeadline?.cancel()
        startupDeadline = nil
        startupCompletion = nil
        cancelFirstFrameDeadline()
        cancelConnectingDeadline()
#if RMACDP_EXPERIMENTAL
        if let latencyActivity {
            ProcessInfo.processInfo.endActivity(latencyActivity)
            self.latencyActivity = nil
        }
        cancelDualDeadline()
        if dualHandlerInstalled {
            webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.dualMessageName)
            dualHandlerInstalled = false
        }
        cancelFixedDeadline()
        if fixedHandlerInstalled {
            webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.fixedMessageName)
            fixedHandlerInstalled = false
        }
        fixedReporter = nil
        // The titlebar button must go inert and drop any pause claim with the
        // session; a late page answer is invalidated by the generation bump.
        resetManualVideoPause()
#endif
        output.fileHandleForReading.readabilityHandler = nil
        errorOutput.fileHandleForReading.readabilityHandler = nil
        process.terminationHandler = nil
        // Closing stdin asks the relay to shut down; terminate is the fallback
        // for a relay that is already wedged.
        try? input.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
        try? errorOutput.fileHandleForWriting.close()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageName)
        webView.navigationDelegate = nil
        webView.stopLoading()
        window.delegate = nil
        window.orderOut(nil)
    }

    /// Hands close orchestration to main when it has a policy. Returning false
    /// keeps the window open; main requests any logout and then stops the
    /// viewer. Without a policy the window closes normally.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let handler = onRequestClose else { return true }
        onRequestClose = nil
        handler()
        return false
    }

    func windowWillClose(_ notification: Notification) {
        stop()
        guard !closeReported else { return }
        closeReported = true
        let handler = onClose
        onClose = nil
        handler?()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if expectedURL != nil { timing?.mark(.pageReady) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        abort("web-content-terminated", message: "The embedded viewer crashed.")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        navigationFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    private func navigationFailed(_ error: Error) {
        let nsError = error as NSError
        // A cancelled load is what teardown looks like, not a failure.
        guard nsError.code != NSURLErrorCancelled else { return }
        logger.error("Navigation failed \(nsError.domain, privacy: .public) \(nsError.code, privacy: .public)")
        abort("navigation-failed", message: "The embedded viewer couldn’t load.")
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let expectedURL, let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let allowed = url.scheme == expectedURL.scheme && url.host == expectedURL.host
            && url.port == expectedURL.port
        decisionHandler(allowed ? .allow : .cancel)
    }
}
