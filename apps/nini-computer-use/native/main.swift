// nini-cu — privileged native helper for the Nini computer-use MCP server.
//
// One process, one subcommand, one JSON object on stdout. The Python side owns
// the MCP protocol, argument validation, audit logging and policy; this helper
// owns only what needs a real macOS process: CGEvent input injection,
// CGWindowList enumeration, permission probes and `screencapture`.
//
// Every successful call prints ``{"ok": true, ...}`` and exits 0. Failures
// print ``{"ok": false, "error": {"code": "...", "message": "..."}}`` and exit
// 3 (permission), 4 (bad input) or 5 (runtime failure) so callers can branch on
// the exit code without parsing prose.
//
// Build: `swiftc -O native/main.swift -o nini-cu` (the Python side does this
// once, into ~/.nini/computer-use/bin/nini-cu).

import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ImageIO

// MARK: - output

func emit(_ payload: [String: Any]) {
    guard
        let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    else {
        FileHandle.standardOutput.write(#"{"ok":false,"error":{"code":"encode_failed"}}"#
            .data(using: .utf8)!)
        FileHandle.standardOutput.write("\n".data(using: .utf8)!)
        return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func die(_ code: String, _ message: String, exit status: Int32) -> Never {
    emit(["ok": false, "error": ["code": code, "message": message]])
    FileHandle.standardError.write("nini-cu: \(code): \(message)\n".data(using: .utf8)!)
    exit(status)
}

// MARK: - arguments

struct Options {
    var values: [String: String] = [:]
    var flags: Set<String> = []

    init(_ args: [String]) {
        var index = 0
        while index < args.count {
            let arg = args[index]
            if arg.hasPrefix("--") {
                let name = String(arg.dropFirst(2))
                // A negative number (`-100`) is a value, not a flag: only `--`
                // introduces a new option.
                if index + 1 < args.count, !args[index + 1].hasPrefix("--") {
                    values[name] = args[index + 1]
                    index += 2
                } else {
                    flags.insert(name)
                    index += 1
                }
            } else {
                index += 1
            }
        }
    }

    func string(_ key: String) -> String? { values[key] }

    func required(_ key: String) -> String {
        guard let value = values[key], !value.isEmpty else {
            die("bad_arguments", "missing --\(key)", exit: 4)
        }
        return value
    }
    func has(_ key: String) -> Bool { flags.contains(key) || values[key] != nil }

    func int(_ key: String, _ fallback: Int? = nil) -> Int {
        guard let raw = values[key] else {
            if let fallback { return fallback }
            die("bad_arguments", "missing --\(key)", exit: 4)
        }
        guard let value = Int(raw) else {
            die("bad_arguments", "--\(key) must be an integer, got \(raw)", exit: 4)
        }
        return value
    }

    func double(_ key: String, _ fallback: Double? = nil) -> Double {
        guard let raw = values[key] else {
            if let fallback { return fallback }
            die("bad_arguments", "missing --\(key)", exit: 4)
        }
        guard let value = Double(raw) else {
            die("bad_arguments", "--\(key) must be a number, got \(raw)", exit: 4)
        }
        return value
    }
}

// MARK: - permissions

/// Return the parent pid of ``pid`` (0 when unknown, e.g. launchd's parent).
func parentPid(of pid: Int32) -> Int32 {
    var info = proc_bsdinfo()
    let size = proc_pidinfo(
        pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)
    )
    guard size > 0 else { return 0 }
    return Int32(info.pbi_ppid)
}

/// Executable name (``python``, ``Terminal``, …) even for CLI processes that
/// ``NSRunningApplication`` does not register as apps.
func processName(of pid: Int32) -> String {
    var buffer = [CChar](repeating: 0, count: 64)
    guard proc_name(pid, &buffer, UInt32(buffer.count)) > 0 else { return "" }
    return String(cString: buffer)
}

/// Walk from this helper's parent towards launchd.
///
/// macOS attributes TCC to the *responsible* process, which in practice is the
/// first ancestor with a real app identity (Terminal, iTerm2, Nini desktop…),
/// not this bare ``nini-cu`` executable. The walk reports that process plus the
/// full chain so ``--doctor`` can tell a human *who* to enable in System
/// Settings instead of leaving them guessing.
func hostProcessChain() -> (host: [String: Any], chain: [[String: Any]]) {
    var chain: [[String: Any]] = []
    var host: [String: Any] = [:]
    var pid = getppid()
    var seen = Set<Int32>()
    var depth = 0

    while pid > 1 && !seen.contains(pid) && depth < 16 {
        seen.insert(pid)
        depth += 1

        let app = NSRunningApplication(processIdentifier: pid)
        let appName = app?.localizedName ?? ""
        let name = !appName.isEmpty ? appName : processName(of: pid)
        let bundle = app?.bundleIdentifier ?? ""
        var entry: [String: Any] = ["pid": Int(pid)]
        if !name.isEmpty { entry["name"] = name }
        if !bundle.isEmpty { entry["bundle_id"] = bundle }
        chain.append(entry)

        if host.isEmpty && !bundle.isEmpty {
            host = entry
        }
        pid = parentPid(of: pid)
    }

    if host.isEmpty {
        host = chain.last ?? [:]
    }
    return (host, chain)
}

func permissionsSnapshot() -> [String: Any] {
    let accessibility = AXIsProcessTrusted()
    let screenRecording = CGPreflightScreenCaptureAccess()
    let (host, chain) = hostProcessChain()
    return [
        "ok": true,
        "accessibility": accessibility,
        "screen_recording": screenRecording,
        "bundle_id": Bundle.main.bundleIdentifier ?? "",
        "pid": Int(ProcessInfo.processInfo.processIdentifier),
        "host": host,
        "chain": chain,
    ]
}

/// Preflight is *advisory* by default but gating: macOS attributes TCC to the
/// responsible parent process (the terminal or the MCP host), so a probe from
/// this child can read `false` while input still works. Setting
/// `NINI_CU_SKIP_PERMISSION_PRECHECK=1` turns the probes into hints and lets the
/// OS decide (it drops unpermitted events silently).
func preflightBypassed() -> Bool {
    let raw = ProcessInfo.processInfo.environment["NINI_CU_SKIP_PERMISSION_PRECHECK"] ?? ""
    return ["1", "true", "yes", "on"].contains(raw.lowercased())
}

func requireAccessibility() {
    if preflightBypassed() { return }
    if !AXIsProcessTrusted() {
        die(
            "permission_denied",
            "Accessibility permission is required for input injection",
            exit: 3
        )
    }
}

func requireScreenRecording() {
    if preflightBypassed() { return }
    if !CGPreflightScreenCaptureAccess() {
        die(
            "permission_denied",
            "Screen Recording permission is required for screenshots and window titles",
            exit: 3
        )
    }
}

// MARK: - windows

func windowList() -> [[String: Any]] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard
        let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]
    else { return [] }
    var out: [[String: Any]] = []
    for item in raw {
        guard let entry = windowEntry(item) else { continue }
        out.append(entry)
    }
    // Frontmost app first — that is what an agent usually cares about.
    let front = frontmostAppName()
    out.sort { lhs, rhs in
        let lhsFront = (lhs["app"] as? String) == front
        let rhsFront = (rhs["app"] as? String) == front
        if lhsFront != rhsFront { return lhsFront }
        return ((lhs["bounds"] as? [String: Int])?["w"] ?? 0) > ((rhs["bounds"] as? [String: Int])?["w"] ?? 0)
    }
    return out
}

func frontmostAppName() -> String {
    NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
}

/// One on-screen, opaque, layer-0 window as a dictionary, or ``nil`` for
/// chrome that input never lands on (menu bar, Dock, zero-sized helpers).
func windowEntry(_ item: [String: Any]) -> [String: Any]? {
    let layer = (item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    guard layer == 0 else { return nil }
    let boundsDict = item[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let x = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0
    let y = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0
    let width = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0
    let height = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0
    guard width >= 1, height >= 1 else { return nil }
    let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    guard alpha > 0 else { return nil }
    let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
    let bundleId = pid > 0
        ? NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier ?? ""
        : ""
    return [
        "id": (item[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
        "app": (item[kCGWindowOwnerName as String] as? String) ?? "",
        "title": (item[kCGWindowName as String] as? String) ?? "",
        "pid": pid,
        "bundle_id": bundleId,
        "layer": layer,
        "alpha": alpha,
        "bounds": [
            "x": Int(x.rounded()),
            "y": Int(y.rounded()),
            "w": Int(width.rounded()),
            "h": Int(height.rounded()),
        ],
    ]
}

/// The topmost window whose bounds contain the point — the window an input
/// event posted at ``(x, y)`` would land on. ``CGWindowListCopyWindowInfo``
/// returns windows front-to-back, so the first hit is the right one.
///
/// Deliberately does *not* preflight Screen Recording: owner name/bounds/pid
/// are readable without it, and only `kCGWindowName` (the title) degrades to
/// "". A missing permission must not break the click guard (the caller falls
/// back to the frontmost app when the result has no app identity at all).
func windowAt(x: Double, y: Double) -> [String: Any]? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard
        let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    for item in raw {
        guard let entry = windowEntry(item) else { continue }
        guard let bounds = entry["bounds"] as? [String: Int] else { continue }
        let bx = Double(bounds["x"] ?? 0)
        let by = Double(bounds["y"] ?? 0)
        let bw = Double(bounds["w"] ?? 0)
        let bh = Double(bounds["h"] ?? 0)
        if x >= bx && x < bx + bw && y >= by && y < by + bh { return entry }
    }
    return nil
}

// MARK: - mouse

func currentPosition() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
}

func postMouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton, click: Int64 = 1) {
    guard
        let event = CGEvent(
            mouseEventSource: nil,
            mouseType: type,
            mouseCursorPosition: point,
            mouseButton: button
        )
    else {
        die("event_failed", "could not create a mouse event", exit: 5)
    }
    if click > 1 { event.setIntegerValueField(.mouseEventClickState, value: click) }
    event.post(tap: .cghidEventTap)
}

func moveMouse(x: Double, y: Double) {
    let point = CGPoint(x: x, y: y)
    postMouse(.mouseMoved, point, .left)
    usleep(20_000)
}

func clickMouse(x: Double, y: Double, button: String, count: Int) {
    let point = CGPoint(x: x, y: y)
    let (down, up, cgButton): (CGEventType, CGEventType, CGMouseButton)
    switch button {
    case "left":
        (down, up, cgButton) = (.leftMouseDown, .leftMouseUp, .left)
    case "right":
        (down, up, cgButton) = (.rightMouseDown, .rightMouseUp, .right)
    default:
        die("bad_arguments", "--button must be left or right, got \(button)", exit: 4)
    }
    // Park the cursor first: a click is delivered at the event location on
    // some apps' hit-testing paths, so the down event must carry the target.
    moveMouse(x: x, y: y)
    for step in 1...max(1, count) {
        postMouse(down, point, cgButton, click: Int64(step))
        usleep(30_000)
        postMouse(up, point, cgButton, click: Int64(step))
        if step < count { usleep(60_000) }
    }
}

func dragMouse(fromX: Double, fromY: Double, toX: Double, toY: Double, button: String, durationMs: Int) {
    let start = CGPoint(x: fromX, y: fromY)
    let end = CGPoint(x: toX, y: toY)
    let cgButton: CGMouseButton = button == "right" ? .right : .left
    let downType: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let dragType: CGEventType = button == "right" ? .rightMouseDragged : .leftMouseDragged
    let upType: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp
    if button != "left" && button != "right" {
        die("bad_arguments", "--button must be left or right, got \(button)", exit: 4)
    }
    moveMouse(x: fromX, y: fromY)
    postMouse(downType, start, cgButton)
    let steps = max(2, min(60, durationMs / 10))
    for step in 1...steps {
        let t = Double(step) / Double(steps)
        let point = CGPoint(x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t)
        postMouse(dragType, point, cgButton)
        usleep(10_000)
    }
    postMouse(upType, end, cgButton)
}

// MARK: - keyboard

let modifierMasks: [String: CGEventFlags] = [
    "cmd": .maskCommand,
    "command": .maskCommand,
    "ctrl": .maskControl,
    "control": .maskControl,
    "alt": .maskAlternate,
    "option": .maskAlternate,
    "opt": .maskAlternate,
    "shift": .maskShift,
    "fn": .maskSecondaryFn,
]

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24, "=": 24, "9": 25, "7": 26,
    "minus": 27, "-": 27, "8": 28, "0": 29, "rightbracket": 30, "]": 30, "o": 31,
    "u": 32, "leftbracket": 33, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
    "l": 37, "j": 38, "quote": 39, "'": 39, "k": 40, "semicolon": 41, ";": 41,
    "backslash": 42, "\\": 42, "comma": 43, ",": 43, "slash": 44, "/": 44, "n": 45,
    "m": 46, "period": 47, ".": 47, "tab": 48, "space": 49, "grave": 50, "`": 50,
    "backspace": 51, "delete": 51, "esc": 53, "escape": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98,
    "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111, "f13": 105,
    "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "forwarddelete": 117, "help": 114,
]

struct KeyStroke {
    var key: String
    var flags: CGEventFlags
    var code: CGKeyCode
}

func parseCombo(_ combo: String) -> KeyStroke {
    let parts = combo.lowercased().split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
    guard let last = parts.last, !last.isEmpty else {
        die("bad_arguments", "empty key combo", exit: 4)
    }
    var flags: CGEventFlags = []
    for token in parts.dropLast() {
        guard let mask = modifierMasks[token] else {
            die("bad_arguments", "unknown modifier '\(token)' in '\(combo)'", exit: 4)
        }
        flags.insert(mask)
    }
    let keyName = last
    guard let code = keyCodes[keyName] else {
        die("bad_arguments", "unknown key '\(keyName)' in '\(combo)'", exit: 4)
    }
    return KeyStroke(key: keyName, flags: flags, code: code)
}

func press(_ stroke: KeyStroke) {
    guard
        let down = CGEvent(keyboardEventSource: nil, virtualKey: stroke.code, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: stroke.code, keyDown: false)
    else {
        die("event_failed", "could not create a keyboard event", exit: 5)
    }
    down.flags = stroke.flags
    up.flags = stroke.flags
    down.post(tap: .cghidEventTap)
    usleep(15_000)
    up.post(tap: .cghidEventTap)
}

func typeUnicode(_ text: String) {
    let units = Array(text.utf16)
    var index = 0
    while index < units.count {
        let end = min(index + 16, units.count)
        let chunk = Array(units[index..<end])
        guard
            let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
            let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        else {
            die("event_failed", "could not create a keyboard event", exit: 5)
        }
        chunk.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: buffer.baseAddress)
            up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: buffer.baseAddress)
        }
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        index = end
        usleep(6_000)
    }
}

/// Every type/data pair on the pasteboard right now. ``NSPasteboardItem``
/// objects become useless once the pasteboard changes, so the bytes are copied
/// out first — this is what lets an image clipboard survive a paste.
func snapshotPasteboard() -> [[NSPasteboard.PasteboardType: Data]] {
    let pasteboard = NSPasteboard.general
    guard let items = pasteboard.pasteboardItems else { return [] }
    return items.map { item in
        var copy: [NSPasteboard.PasteboardType: Data] = [:]
        for type in item.types {
            if let data = item.data(forType: type) { copy[type] = data }
        }
        return copy
    }
}

func restorePasteboard(_ snapshot: [[NSPasteboard.PasteboardType: Data]]) {
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    guard !snapshot.isEmpty else { return }
    let items: [NSPasteboardItem] = snapshot.map { entry in
        let item = NSPasteboardItem()
        for (type, data) in entry { item.setData(data, forType: type) }
        return item
    }
    pasteboard.writeObjects(items)
}

func pasteText(_ text: String) {
    let saved = snapshotPasteboard()
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    pasteboard.setString(text, forType: .string)
    usleep(40_000)
    press(parseCombo("cmd+v"))
    usleep(180_000)
    // Restore what was there before: typing must not destroy the user's
    // clipboard, images included.
    restorePasteboard(saved)
}

// MARK: - screenshot

func pngSize(_ path: String) -> (Int, Int)? {
    guard
        let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
    else { return nil }
    let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    if width > 0 && height > 0 { return (width, height) }
    return nil
}

/// PNG encoding of ``image`` into memory.
func pngData(_ image: CGImage) -> Data? {
    let output = NSMutableData()
    guard
        let destination = CGImageDestinationCreateWithData(
            output, "public.png" as CFString, 1, nil
        )
    else { return nil }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return output as Data
}

/// Re-encode ``path`` as a PNG no larger than ``maxBytes``, halving each side
/// until it fits. Returns the dimensions/size actually written, or ``nil``
/// when the image cannot be read or does not fit even after 8 halvings.
func shrinkPng(_ path: String, maxBytes: Int) -> (width: Int, height: Int, bytes: Int)? {
    guard
        let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
        var image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { return nil }
    var width = image.width
    var height = image.height
    for _ in 0..<8 {
        width /= 2
        height /= 2
        if width < 1 || height < 1 { return nil }
        guard
            let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
        else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let scaled = context.makeImage() else { return nil }
        image = scaled
        guard let data = pngData(image) else { return nil }
        if data.count <= maxBytes {
            do {
                try data.write(to: URL(fileURLWithPath: path), options: .atomic)
            } catch {
                return nil
            }
            return (width, height, data.count)
        }
    }
    return nil
}

func captureScreenshot(out: String, display: Int, region: [Int]?, maxBytes: Int) {
    requireScreenRecording()
    var args = ["-x", "-o", "-t", "png"]
    if display > 0 { args += ["-D", String(display + 1)] }  // screencapture is 1-based
    if let region, region.count == 4 {
        args += ["-R", "\(region[0]),\(region[1]),\(region[2]),\(region[3])"]
    }
    args.append(out)
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    process.arguments = args
    let pipe = Pipe()
    process.standardError = pipe
    do {
        try process.run()
    } catch {
        die("capture_failed", "could not launch screencapture: \(error)", exit: 5)
    }
    process.waitUntilExit()
    if process.terminationStatus != 0 {
        let stderr = String(
            data: pipe.fileHandleForReading.readDataToEndOfFile(),
            encoding: .utf8
        ) ?? ""
        die(
            "capture_failed",
            "screencapture exited \(process.terminationStatus): \(stderr.trimmingCharacters(in: .whitespacesAndNewlines))",
            exit: 5
        )
    }
    guard var (width, height) = pngSize(out) else {
        die("capture_failed", "screencapture produced no readable PNG at \(out)", exit: 5)
    }
    func fileSize() -> Int {
        (try? FileManager.default.attributesOfItem(atPath: out)[.size] as? NSNumber)??.intValue ?? 0
    }
    var size = fileSize()
    // A Retina full-screen PNG is routinely larger than the MCP line the client
    // will read (5 MiB is ~6.7 MiB of base64). Halve the image until it fits
    // instead of failing the call: a 1x screenshot is still readable.
    var downscaled = false
    if maxBytes > 0 && size > maxBytes {
        if let fitted = shrinkPng(out, maxBytes: maxBytes) {
            width = fitted.width
            height = fitted.height
            size = fitted.bytes
            downscaled = true
        }
    }
    let main = NSScreen.main
    let pointWidth = main.map { Int($0.frame.width) } ?? 0
    let scale = pointWidth > 0 ? Double(width) / Double(pointWidth) : 1
    emit([
        "ok": true,
        "path": out,
        "width": width,
        "height": height,
        "bytes": size,
        "scale": scale,
        "downscaled": downscaled,
        "display": display,
        "region": region ?? [],
    ])
}

// MARK: - main

let rawArgs = Array(CommandLine.arguments.dropFirst())
guard let command = rawArgs.first else {
    die(
        "usage",
        "usage: nini-cu <permissions|frontmost|windows|window_at|position|screenshot|move|click|drag|type|key|scroll>",
        exit: 4
    )
}
let opts = Options(Array(rawArgs.dropFirst()))

switch command {
case "permissions":
    emit(permissionsSnapshot())

case "frontmost":
    let app = NSWorkspace.shared.frontmostApplication
    emit([
        "ok": true,
        "app": app?.localizedName ?? "",
        "bundle_id": app?.bundleIdentifier ?? "",
        "pid": app.map { Int($0.processIdentifier) } ?? 0,
    ])

case "windows":
    requireScreenRecording()
    emit(["ok": true, "windows": windowList()])

case "window_at":
    // No permission preflight: bounds/owner/pid come back even without Screen
    // Recording (only the title degrades to ""), and the click guard must not
    // stop working just because the title is unreadable.
    let x = opts.double("x")
    let y = opts.double("y")
    var payload: [String: Any] = ["ok": true]
    if let hit = windowAt(x: x, y: y) { payload["window"] = hit }
    emit(payload)

case "position":
    let point = currentPosition()
    emit(["ok": true, "x": Int(point.x.rounded()), "y": Int(point.y.rounded())])

case "screenshot":
    let out = opts.required("out")
    let display = opts.int("display", 0)
    var region: [Int]? = nil
    if let raw = opts.string("region") {
        let parts = raw.split(separator: ",").map { String($0) }
        guard parts.count == 4 else {
            die("bad_arguments", "--region must be x,y,w,h", exit: 4)
        }
        let numbers = parts.map { Int($0) ?? Int.min }
        guard !numbers.contains(Int.min) else {
            die("bad_arguments", "--region must be x,y,w,h in integers", exit: 4)
        }
        region = numbers
    }
    captureScreenshot(
        out: out, display: display, region: region, maxBytes: opts.int("max-bytes", 0)
    )

case "move":
    requireAccessibility()
    let x = opts.double("x")
    let y = opts.double("y")
    moveMouse(x: x, y: y)
    let actual = currentPosition()
    emit(["ok": true, "x": Int(actual.x.rounded()), "y": Int(actual.y.rounded())])

case "click":
    requireAccessibility()
    let x = opts.double("x")
    let y = opts.double("y")
    let button = opts.string("button") ?? "left"
    let count = opts.int("count", 1)
    clickMouse(x: x, y: y, button: button, count: count)
    emit(["ok": true, "x": Int(x.rounded()), "y": Int(y.rounded()), "button": button, "count": count])

case "drag":
    requireAccessibility()
    let fromX = opts.double("from-x")
    let fromY = opts.double("from-y")
    let toX = opts.double("to-x")
    let toY = opts.double("to-y")
    let button = opts.string("button") ?? "left"
    let duration = opts.int("duration-ms", 250)
    dragMouse(
        fromX: fromX, fromY: fromY, toX: toX, toY: toY,
        button: button, durationMs: duration
    )
    emit(["ok": true])

case "type":
    requireAccessibility()
    let text = opts.string("text") ?? ""
    if text.isEmpty { die("bad_arguments", "empty --text", exit: 4) }
    if opts.has("paste") {
        pasteText(text)
        emit(["ok": true, "mode": "paste", "chars": text.count])
    } else {
        typeUnicode(text)
        emit(["ok": true, "mode": "unicode", "chars": text.count])
    }

case "key":
    requireAccessibility()
    let combo = opts.required("combo")
    let stroke = parseCombo(combo)
    press(stroke)
    emit(["ok": true, "combo": combo])

case "scroll":
    requireAccessibility()
    let dx = opts.double("dx", 0)
    let dy = opts.double("dy", 0)
    guard
        let event = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel,
            wheelCount: 2,
            wheel1: Int32(dy),
            wheel2: Int32(dx),
            wheel3: 0
        )
    else {
        die("event_failed", "could not create a scroll event", exit: 5)
    }
    event.location = currentPosition()
    event.post(tap: .cghidEventTap)
    emit(["ok": true, "dx": dx, "dy": dy])

default:
    die("bad_arguments", "unknown command '\(command)'", exit: 4)
}
