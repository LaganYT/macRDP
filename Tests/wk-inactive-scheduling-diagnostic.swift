// Opt-in diagnostic: hidden-WKWebView timer and message scheduling under
// WebKit's public `WKPreferences.inactiveSchedulingPolicy` plus the private
// opt-outs the viewer applies on top.
//
// Reconciled against Sources/DesktopViewer.swift and the macOS SDK's
// WebKit.framework/Headers/WKPreferences.h (macOS 26.5.1, 2026-12-13):
//
//   * `inactiveSchedulingPolicy` is PUBLIC API on macOS 14+ (iOS 17+).
//     WKInactiveSchedulingPolicy is Suspend = 0, Throttle = 1, None = 2, as
//     declared by the SDK header. It governs scheduling while the web view is
//     inactive and detached from the view hierarchy; it does NOT by itself
//     disable hidden-page DOM timer throttling.
//   * Sources/DesktopViewer.swift prefers `.none` on macOS 14+ and falls back
//     to private BOOL WKPreferences setters only on older systems. It is one
//     strategy or the other, never both.
//   * The viewer also sets `_setWindowOcclusionDetectionEnabled:` false on the
//     WKWebView so a covered window is not classified as hidden. That selector
//     is private; the scheduling policy above is not.
//
// This file is deliberately NOT `*.mjs`, so `Tests/check-offline.sh` never
// discovers or runs it. Nothing here loads a URL, opens a visible window,
// activates the app, touches the running macRDP app, or changes system state:
// it creates one off-screen NSWindow that is never ordered front, loads
// synthetic HTML with `loadHTMLString`, and measures what the page reports
// back over a WKScriptMessageHandler.
//
// Build and run (one process per arm keeps arms isolated; repeat each arm a
// few times):
//
//   swiftc -O Tests/wk-inactive-scheduling-diagnostic.swift \
//       -o /tmp/wk-inactive-scheduling
//   /tmp/wk-inactive-scheduling --arm default --duration 30
//   /tmp/wk-inactive-scheduling --arm prod    --duration 30
//   /tmp/wk-inactive-scheduling --arm legacy  --duration 30
//   /tmp/wk-inactive-scheduling --arm none    --duration 30
//
// Arms:
//   default  changes nothing (WebKit's own default policy).
//   suspend  public `inactiveSchedulingPolicy = .suspend` (raw 0).
//   throttle public `inactiveSchedulingPolicy = .throttle` (raw 1).
//   none     public `inactiveSchedulingPolicy = .none` (raw 2).
//   legacy   private BOOL WKPreferences setters only, exactly the pre-macOS-14
//            fallback in Sources/DesktopViewer.swift. No public policy and no
//            occlusion opt-out.
//   prod     the current staged strategy from Sources/DesktopViewer.swift:
//            public `.none` when available, otherwise the legacy setters, plus
//            the `_setWindowOcclusionDetectionEnabled:` opt-out on the web
//            view. It deliberately does not mirror the viewer's ProcessInfo
//            latency activity: that is an App Nap guard, not a WebKit
//            scheduling policy, and it would confound this measurement.
//
// The page records two things:
//   * setInterval gaps, which show timer clamping (reduced cadence) versus
//     suspension (no execution for a long stretch);
//   * a bounded MessageChannel burst started by each timer tick. Each message
//     posts the next one as a macrotask, so it adds no wake source of its own:
//     the only thing that starts a burst is the existing interval. Delivery
//     latency then says whether the event loop still services non-timer tasks
//     while timers are clamped. A suspended page completes no burst at all.

import AppKit
import WebKit
import ObjectiveC

// MARK: - Options

struct Options {
    var arm = "default"
    var duration = 12.0
    var interval = 50.0
    var burst = 8

    static func parse(_ args: [String]) -> Options {
        var options = Options()
        var index = 1
        while index < args.count {
            let arg = args[index]
            let next = index + 1 < args.count ? args[index + 1] : nil
            switch arg {
            case "--arm": options.arm = next ?? options.arm; index += 2
            case "--duration": options.duration = Double(next ?? "") ?? options.duration; index += 2
            case "--interval": options.interval = Double(next ?? "") ?? options.interval; index += 2
            case "--burst": options.burst = Int(next ?? "") ?? options.burst; index += 2
            case "--help", "-h":
                print("usage: wk-inactive-scheduling [--arm default|suspend|throttle|none|legacy|prod] [--duration seconds] [--interval ms] [--burst messages]")
                exit(0)
            default:
                print("unknown argument: \(arg)")
                exit(2)
            }
        }
        return options
    }
}

// MARK: - Page recorder

/// Receives `{type:"start"|"gap"|"burst", ...}` messages from the synthetic page.
final class Recorder: NSObject, WKScriptMessageHandler {
    private(set) var gaps: [Double] = []
    private(set) var arrivalOffsets: [Double] = []
    /// Per completed burst: each MessageChannel delivery latency, in ms.
    private(set) var bursts: [[Double]] = []
    /// Per completed burst: how many extra timer ticks elapsed while it ran.
    private(set) var burstDeferredTicks: [Int] = []
    private(set) var visibility = "unknown"
    private(set) var hasFocus = false
    private(set) var startedAt = Date()

    func reset() {
        gaps.removeAll()
        arrivalOffsets.removeAll()
        bursts.removeAll()
        burstDeferredTicks.removeAll()
        visibility = "unknown"
        hasFocus = false
        startedAt = Date()
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }
        switch type {
        case "start":
            visibility = body["visibility"] as? String ?? "unknown"
            hasFocus = body["hasFocus"] as? Bool ?? false
            startedAt = Date()
        case "gap":
            if let gap = number(body["gap"]), gap.isFinite, gap >= 0 {
                gaps.append(gap)
                arrivalOffsets.append(Date().timeIntervalSince(startedAt))
            }
        case "burst":
            let latencies = (body["latencies"] as? [Any])?
                .compactMap(number)
                .filter { $0.isFinite && $0 >= 0 } ?? []
            guard !latencies.isEmpty else { return }
            bursts.append(latencies)
            burstDeferredTicks.append(Int(number(body["deferred"]) ?? 0))
        default:
            break
        }
    }
}

/// JavaScript numbers arrive as NSNumber, which does not always bridge to
/// Double under `as?`; accept both spellings.
func number(_ value: Any?) -> Double? {
    if let number = value as? NSNumber { return number.doubleValue }
    return value as? Double
}

// MARK: - Arms and WebKit helpers

enum Arm: String {
    case `default`, suspend, throttle, none, legacy, prod

    /// Raw WKInactiveSchedulingPolicy value, or nil when the arm does not set
    /// the public policy directly. Values come from the SDK header.
    var policyValue: Int? {
        switch self {
        case .default, .legacy, .prod: return nil
        case .suspend: return 0
        case .throttle: return 1
        case .none: return 2
        }
    }
}

/// The same three private selectors and the same one-strategy-or-the-other
/// staging as Sources/DesktopViewer.swift. Kept here as the legacy arm.
let privateSelectors = [
    "_setPageVisibilityBasedProcessSuppressionEnabled:",
    "_setHiddenPageDOMTimerThrottlingEnabled:",
    "_setHiddenPageDOMTimerThrottlingAutoIncreases:",
]

func privateSetterAvailable() -> Bool {
    privateSelectors.contains { class_getInstanceMethod(WKPreferences.self, Selector($0)) != nil }
}

/// Mirrors the legacy private-preference fallback. Each setter is applied only
/// after its real Objective-C encoding proves a single BOOL argument; the
/// numeric frame offsets in WebKit's encodings are ignored for that check.
func applyPrivatePreferences(to preferences: WKPreferences) {
    typealias BoolSetter = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
    for name in privateSelectors {
        let selector = Selector(name)
        guard preferences.responds(to: selector),
              let method = class_getInstanceMethod(type(of: preferences), selector),
              let encodingPtr = method_getTypeEncoding(method) else {
            print("preference unavailable: \(name)")
            continue
        }
        let encoding = String(cString: encodingPtr)
        let stripped = encoding.replacingOccurrences(of: "[0-9]", with: "",
                                                    options: .regularExpression)
        guard stripped == "v@:B" || stripped == "v@:c" else {
            print("preference \(name) rejected: encoding \(encoding)")
            continue
        }
        let setter = unsafeBitCast(method_getImplementation(method), to: BoolSetter.self)
        setter(preferences, selector, ObjCBool(false))
    }
}

/// The public enum, with the pre-macOS-14 SPI spelling kept only as a fallback
/// so the raw-value arms still exist on an older machine.
func applyPolicy(_ raw: Int, to preferences: WKPreferences) {
    if #available(macOS 14.0, *) {
        if let policy = WKPreferences.InactiveSchedulingPolicy(rawValue: raw) {
            preferences.inactiveSchedulingPolicy = policy
        }
    } else {
        preferences.setValue(raw, forKey: "inactiveSchedulingPolicy")
    }
}

func policyValue(of preferences: WKPreferences) -> Int? {
    if #available(macOS 14.0, *) {
        return preferences.inactiveSchedulingPolicy.rawValue
    }
    let selector = NSSelectorFromString("inactiveSchedulingPolicy")
    guard preferences.responds(to: selector) else { return nil }
    return preferences.value(forKey: "inactiveSchedulingPolicy") as? Int
}

/// Mirrors disableWindowOcclusionDetection(on:) in Sources/DesktopViewer.swift.
/// Returns whether the private setter was found, validated, and called.
@discardableResult
func applyOcclusionOptOut(to webView: WKWebView) -> Bool {
    let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    guard webView.responds(to: selector),
          let method = class_getInstanceMethod(type(of: webView), selector),
          let encodingPtr = method_getTypeEncoding(method) else { return false }
    let encoding = String(cString: encodingPtr)
    let stripped = encoding.replacingOccurrences(of: "[0-9]", with: "",
                                                options: .regularExpression)
    guard stripped == "v@:B" || stripped == "v@:c" else {
        print("occlusion selector rejected: encoding \(encoding)")
        return false
    }
    print("occlusion selector: \(selector) encoding \(encoding)")
    typealias BoolSetter = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
    let setter = unsafeBitCast(method_getImplementation(method), to: BoolSetter.self)
    setter(webView, selector, ObjCBool(false))
    return true
}

// MARK: - Synthetic page (local, no resources, no network)

func syntheticHTML(interval: Double, burstSize: Int) -> String {
    """
    <!doctype html><meta charset="utf-8"><title>scheduling diagnostic</title>
    <script>
    (function () {
      const interval = \(interval);
      const burstSize = \(burstSize);
      const post = (payload) => window.webkit.messageHandlers.diag.postMessage(payload);
      post({type: "start", visibility: document.visibilityState,
            hasFocus: document.hasFocus(), interval: interval});

      // Bounded MessageChannel burst. Only an interval tick starts one; each
      // delivery schedules the next as a macrotask, so the burst adds no
      // timer or wake source of its own.
      const channel = new MessageChannel();
      let burst = null;
      channel.port2.onmessage = () => {
        const now = performance.now();
        if (!burst) return;
        burst.latencies.push(now - burst.sentAt);
        if (burst.latencies.length >= burstSize) {
          const done = burst;
          burst = null;
          post({type: "burst", latencies: done.latencies,
                span: now - done.startedAt, deferred: done.deferred});
        } else {
          burst.sentAt = performance.now();
          channel.port1.postMessage(0);
        }
      };

      let last = performance.now();
      setInterval(function () {
        const now = performance.now();
        post({type: "gap", gap: now - last, at: now});
        last = now;
        if (burst) {
          burst.deferred += 1;
        } else {
          burst = {latencies: [], deferred: 0,
                   sentAt: performance.now(), startedAt: now};
          channel.port1.postMessage(0);
        }
      }, interval);
    })();
    </script>
    """
}

// MARK: - Stats

func percentile(_ values: [Double], _ fraction: Double) -> Double {
    guard !values.isEmpty else { return .nan }
    let sorted = values.sorted()
    let position = Int((Double(sorted.count - 1) * fraction).rounded())
    return sorted[min(max(position, 0), sorted.count - 1)]
}

func format(_ value: Double) -> String {
    value.isFinite ? String(format: "%.1f", value) : "n/a"
}

// MARK: - Main

let options = Options.parse(CommandLine.arguments)
guard let arm = Arm(rawValue: options.arm) else {
    print("unknown arm: \(options.arm)")
    exit(2)
}
guard options.duration > 0, options.interval > 0, options.burst > 0 else {
    print("duration, interval and burst must be positive")
    exit(2)
}

let app = NSApplication.shared
// Accessory: no Dock icon and no menu bar; the window below is never ordered
// front, so this process never takes focus.
app.setActivationPolicy(.accessory)

let window = NSWindow(
    contentRect: NSRect(x: -20000, y: -20000, width: 640, height: 480),
    styleMask: [.borderless], backing: .buffered, defer: false
)
window.isReleasedWhenClosed = false

let configuration = WKWebViewConfiguration()
var strategy = "unchanged"
var publicAvailable = false
if #available(macOS 14.0, *) { publicAvailable = true }
let privateAvailable = privateSetterAvailable()

switch arm {
case .default:
    strategy = "WebKit default"
case .suspend, .throttle, .none:
    applyPolicy(arm.policyValue!, to: configuration.preferences)
    strategy = "public policy raw \(arm.policyValue!)"
case .legacy:
    applyPrivatePreferences(to: configuration.preferences)
    strategy = "private preferences only"
case .prod:
    // Exactly WebKitSuspensionMitigation.strategy + disableBackgroundThrottling.
    if publicAvailable {
        applyPolicy(WKPreferences.InactiveSchedulingPolicy.none.rawValue,
                    to: configuration.preferences)
        strategy = "public .none"
    } else if privateAvailable {
        applyPrivatePreferences(to: configuration.preferences)
        strategy = "private preferences (pre-macOS-14 fallback)"
    } else {
        strategy = "unavailable (nothing applied)"
    }
}

let recorder = Recorder()
configuration.userContentController.add(recorder, name: "diag")

let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 640, height: 480),
                        configuration: configuration)
window.contentView = webView
let occlusionApplied = arm == .prod ? applyOcclusionOptOut(to: webView) : false

final class Navigator: NSObject, WKNavigationDelegate {
    var finished = false
    var terminated = false
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finished = true }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!,
                 withError error: Error) { print("navigation failed: \(error)"); finished = true }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) { print("provisional navigation failed: \(error)"); finished = true }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { terminated = true }
}
let navigator = Navigator()
webView.navigationDelegate = navigator

print("WKWebView inactive-scheduling diagnostic")
print("macOS: \(ProcessInfo.processInfo.operatingSystemVersionString)")
print("arm: \(arm.rawValue) — \(strategy)")
print("public inactiveSchedulingPolicy available: \(publicAvailable), private setters available: \(privateAvailable)")
print("policy before load: \(policyValue(of: configuration.preferences).map(String.init) ?? "unavailable")")
print("occlusion opt-out applied: \(occlusionApplied)")
print("window: never ordered front, isVisible=\(window.isVisible)")

let loadStart = Date()
webView.loadHTMLString(syntheticHTML(interval: options.interval, burstSize: options.burst),
                       baseURL: nil)
let loadDeadline = Date().addingTimeInterval(5)
while !navigator.finished && Date() < loadDeadline {
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
}
let loadDuration = Date().timeIntervalSince(loadStart)
guard navigator.finished else {
    print("load: TIMEOUT after \(format(loadDuration)) s")
    exit(1)
}
print("load: \(format(loadDuration * 1000)) ms, page visibility=\(recorder.visibility), hasFocus=\(recorder.hasFocus)")

let measureStart = Date()
let measureEnd = measureStart.addingTimeInterval(options.duration)
while Date() < measureEnd {
    RunLoop.main.run(until: min(measureEnd, Date().addingTimeInterval(0.05)))
}
let elapsed = Date().timeIntervalSince(measureStart)

let gaps = recorder.gaps
let ticks = gaps.count
let expected = elapsed / (options.interval / 1000)
let median = percentile(gaps, 0.5)
let p95 = percentile(gaps, 0.95)
let maximum = gaps.max() ?? .nan
let lastTick = recorder.arrivalOffsets.last ?? 0
let tailSilence = max(0, elapsed - lastTick)

// A timer clamp is a reduced but steady cadence; suspension is a long stall
// or the page going silent before the window ends. The 20x interval floor
// keeps a 1 s hidden-page clamp from being mistaken for suspension at 50 ms.
let suspensionThreshold = max(1500.0, options.interval * 20)
let suspensionGaps = gaps.filter { $0 >= suspensionThreshold }
let suspended = ticks == 0 || !suspensionGaps.isEmpty
    || tailSilence * 1000 >= suspensionThreshold
let clampRatio = ticks > 0 ? median / options.interval : .nan
let clamped = ticks > 0 && clampRatio >= 1.5

let burstLatencies = recorder.bursts.flatMap { $0 }
let burstMedian = percentile(burstLatencies, 0.5)
let burstP95 = percentile(burstLatencies, 0.95)
let burstMax = burstLatencies.max() ?? .nan
let deferredTicks = recorder.burstDeferredTicks.reduce(0, +)
let unmatchedTicks = max(0, ticks - recorder.bursts.count)
let burstResponsive = !burstLatencies.isEmpty && burstMedian < 100

func bucket(_ gap: Double) -> String {
    if gap <= options.interval * 1.5 { return "<=1.5x" }
    if gap <= options.interval * 4 { return "1.5-4x" }
    if gap <= options.interval * 20 { return "4-20x" }
    return ">20x"
}
let buckets = Dictionary(grouping: gaps, by: bucket).mapValues(\.count)

print("duration: \(format(elapsed)) s, timer interval: \(format(options.interval)) ms, expected ticks: \(format(expected))")
print("observed ticks: \(ticks) (\(format(expected > 0 ? 100 * Double(ticks) / expected : 0))%)")
print("gaps (ms): median=\(format(median)) p95=\(format(p95)) max=\(format(maximum))")
print("gap buckets: " + ["<=1.5x", "1.5-4x", "4-20x", ">20x"]
    .map { "\($0)=\(buckets[$0] ?? 0)" }.joined(separator: " "))
print("suspension-sized gaps (\(format(suspensionThreshold)) ms): \(suspensionGaps.count), tail silence: \(format(tailSilence * 1000)) ms, web process terminated: \(navigator.terminated)")
print("MessageChannel bursts: completed=\(recorder.bursts.count)/\(ticks) ticks, deferred ticks=\(deferredTicks), unmatched ticks=\(unmatchedTicks)")
print("MessageChannel delivery (ms): median=\(format(burstMedian)) p95=\(format(burstP95)) max=\(format(burstMax))")

var verdicts: [String] = []
if navigator.terminated {
    verdicts.append("WEB PROCESS TERMINATED (not merely suspended)")
} else if suspended {
    let longest = suspensionGaps.max() ?? tailSilence * 1000
    verdicts.append("SUSPENDED (longest observed stall \(format(longest)) ms)")
} else if clamped {
    let cadence = "timers at \(format(median)) ms (\(format(clampRatio))x requested)"
    if burstResponsive {
        verdicts.append("TIMER CLAMP ONLY (\(cadence); MessageChannel median \(format(burstMedian)) ms, event loop responsive)")
    } else if burstLatencies.isEmpty {
        verdicts.append("THROTTLED (\(cadence); no MessageChannel burst completed)")
    } else {
        verdicts.append("SCHEDULING THROTTLED (\(cadence); MessageChannel median \(format(burstMedian)) ms)")
    }
} else {
    verdicts.append("RUNNING at requested cadence")
}
if !suspended && !clamped && ticks > 0 && !burstResponsive && !burstLatencies.isEmpty {
    verdicts.append("MessageChannel delivery is slow despite normal timer cadence")
}
print("verdict: " + verdicts.joined(separator: "; "))

// Tear the hidden web view down and exit without waiting for WebKit teardown.
configuration.userContentController.removeScriptMessageHandler(forName: "diag")
webView.removeFromSuperview()
fflush(stdout)
exit(0)
