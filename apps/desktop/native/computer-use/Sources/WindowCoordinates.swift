import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Window-server identity for screenshot-based input. No AX element is required.
private struct SelectedWindow {
    let pid: pid_t
    let id: UInt32
    let frame: CGRect
}
private struct WindowCaptureGeometry {
    let window: SelectedWindow
    let pixelsWide: Int
    let pixelsHigh: Int
}
private var selectedCoordinateWindow: SelectedWindow?
private var coordinateCapture: WindowCaptureGeometry?

private func targetWindows(_ pid: pid_t) -> [SelectedWindow] {
    let flags: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rows = CGWindowListCopyWindowInfo(flags, kCGNullWindowID) as? [[String: Any]] else { return [] }
    return rows.compactMap { row in
        guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber, owner.int32Value == pid,
              let number = row[kCGWindowNumber as String] as? NSNumber,
              let layer = row[kCGWindowLayer as String] as? NSNumber, layer.intValue == 0,
              let bounds = row[kCGWindowBounds as String] as? [String: Any],
              let x = (bounds["X"] as? NSNumber)?.doubleValue, let y = (bounds["Y"] as? NSNumber)?.doubleValue,
              let width = (bounds["Width"] as? NSNumber)?.doubleValue,
              let height = (bounds["Height"] as? NSNumber)?.doubleValue,
              x.isFinite, y.isFinite, width.isFinite, height.isFinite, width >= 32, height >= 32 else { return nil }
        return SelectedWindow(pid: pid, id: number.uint32Value, frame: CGRect(x: x, y: y, width: width, height: height))
    }
}

func coordinateAppList() -> String {
    let apps = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular && PolicyStore.checkApp($0) == nil }
        .sorted { ($0.localizedName ?? "") < ($1.localizedName ?? "") }
    let values: [[String: Any]] = apps.map { app in
        let id = String(app.processIdentifier)
        let windows = targetWindows(app.processIdentifier).map { ["id": Int($0.id), "app": id] as [String: Any] }
        return ["id": id, "displayName": app.localizedName ?? "", "isRunning": true, "windows": windows]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: values), let text = String(data: data, encoding: .utf8) else {
        return "error: could not list applications"
    }
    return text
}

private func coordinateApp(_ args: [String: Any]) -> Result<NSRunningApplication, String> {
    guard let query = args["app"] as? String, let resolved = resolveApp(query) else { return .failure("error: app is unavailable") }
    if let reason = PolicyStore.checkApp(resolved.app) { return .failure(reason) }
    return .success(resolved.app)
}

func coordinateWindowList(_ args: [String: Any]) -> String {
    let app: NSRunningApplication
    switch coordinateApp(args) {
    case .failure(let error): return error
    case .success(let value): app = value
    }
    let windows = targetWindows(app.processIdentifier)
    let list = windows.map { ["id": Int($0.id), "width": $0.frame.width, "height": $0.frame.height] as [String: Any] }
    guard let data = try? JSONSerialization.data(withJSONObject: ["windows": list]), let text = String(data: data, encoding: .utf8) else {
        return "error: could not list app windows"
    }
    return text
}

func coordinateWindowSelect(_ args: [String: Any]) -> String {
    selectedCoordinateWindow = nil
    coordinateCapture = nil
    let app: NSRunningApplication
    switch coordinateApp(args) {
    case .failure(let error): return error
    case .success(let value): app = value
    }
    let windows = targetWindows(app.processIdentifier)
    let selected: SelectedWindow?
    if let raw = strictInputInteger(args["window_id"]), raw > 0, raw <= Int(UInt32.max) {
        selected = windows.first { $0.id == UInt32(raw) }
    } else if args["window_id"] != nil {
        return "error: window_id must be a positive window identifier"
    } else {
        let frontmost = windows.filter { targetIsFrontmost(pid: $0.pid, windowID: $0.id) }
        selected = windows.count == 1 ? windows[0] : (frontmost.count == 1 ? frontmost[0] : nil)
    }
    guard let selected else { return "error: select one current app window from list_app_windows" }
    selectedCoordinateWindow = selected
    let info: [String: Any] = ["window_id": Int(selected.id), "width": selected.frame.width, "height": selected.frame.height]
    guard let data = try? JSONSerialization.data(withJSONObject: info), let text = String(data: data, encoding: .utf8) else {
        return "error: could not select app window"
    }
    return text
}

private func currentCoordinateWindow(_ args: [String: Any]) -> Result<SelectedWindow, String> {
    let app: NSRunningApplication
    switch coordinateApp(args) {
    case .failure(let error): return .failure(error)
    case .success(let value): app = value
    }
    guard let selected = selectedCoordinateWindow, selected.pid == app.processIdentifier,
          let requested = strictInputInteger(args["window_id"]), requested == Int(selected.id),
          let live = targetWindows(selected.pid).first(where: { $0.id == selected.id }) else {
        return .failure("error: select this current app window first")
    }
    return .success(live)
}

func coordinateScreenshot(_ args: [String: Any]) -> [String: Any] {
    coordinateCapture = nil
    let window: SelectedWindow
    switch currentCoordinateWindow(args) {
    case .failure(let error): return textResult(error, isError: true)
    case .success(let value): window = value
    }
    let encoding: ImageEncoding
    do { encoding = try ImageEncoding.parse(args) } catch { return textResult("\(error)", isError: true) }
    guard let shot = captureWindow(pid: window.pid, maxWidth: clampedMaxWidth(args), encoding: encoding, windowID: window.id) else {
        if !CGPreflightScreenCaptureAccess() { return textResult(captureErrorText("the selected window"), isError: true, diagnostic: "screen") }
        return textResult("error: selected window could not be captured", isError: true)
    }
    guard shot.pixelWidth > 0, shot.pixelHeight > 0,
          shot.frame == window.frame else {
        return textResult("error: selected window could not be captured with verified geometry", isError: true)
    }
    // Recheck after capture so a window replaced or moved during capture cannot establish input coordinates.
    guard case .success(let current) = currentCoordinateWindow(args), current.frame == window.frame else {
        return textResult("error: selected window changed during capture", isError: true)
    }
    coordinateCapture = WindowCaptureGeometry(window: current, pixelsWide: shot.pixelWidth, pixelsHigh: shot.pixelHeight)
    return imageResult(shot, label: "selected window")
}

private func coordinatePoint(_ x: Any?, _ y: Any?, capture: WindowCaptureGeometry) -> CGPoint? {
    guard let x = strictInputNumber(x), let y = strictInputNumber(y),
          x.isFinite, y.isFinite, x >= 0, y >= 0,
          x < Double(capture.pixelsWide), y < Double(capture.pixelsHigh) else { return nil }
    let frame = capture.window.frame
    return CGPoint(x: frame.minX + x * frame.width / Double(capture.pixelsWide),
                   y: frame.minY + y * frame.height / Double(capture.pixelsHigh))
}

func coordinateWindowAction(_ name: String, _ args: [String: Any], diagnostic: ((String) -> Void)? = nil) -> String {
    guard !RemoteControl.isEnabled else { return "error: remote native control is unavailable" }
    guard AXIsProcessTrusted() else {
        diagnostic?("accessibility")
        return "error: Accessibility is not available to the computer helper. Check Clowdy Settings > System Access"
    }
    let window: SelectedWindow
    switch currentCoordinateWindow(args) {
    case .failure(let error): return error
    case .success(let value): window = value
    }
    guard let capture = coordinateCapture, capture.window.id == window.id, capture.window.pid == window.pid,
          capture.window.frame == window.frame else { return "error: capture this window again before coordinate input" }
    guard let point = coordinatePoint(args["x"], args["y"], capture: capture) else { return "error: coordinates are outside the captured window" }
    let target = WindowTarget(pid: window.pid, wid: window.id, frame: window.frame)
    guard targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return "error: the selected window must be frontmost" }
    switch name {
    case "window_click":
        let count = strictInputInteger(args["click_count"]) ?? 1
        guard (args["click_count"] == nil || strictInputInteger(args["click_count"]) != nil), count >= 1 && count <= 3 else {
            return "error: click_count must be an integer between 1 and 3"
        }
        guard args["mouse_button"] == nil || args["mouse_button"] is String else { return "error: invalid mouse button" }
        let button = (args["mouse_button"] as? String) ?? "left"
        guard ["left", "right", "middle", "l", "r", "m"].contains(button.lowercased()) else {
            return "error: unsupported mouse button"
        }
        let duration = strictInputInteger(args["duration_ms"]) ?? 28
        guard args["duration_ms"] == nil || (strictInputInteger(args["duration_ms"]) != nil && (0...5000).contains(duration)) else {
            return "error: duration_ms must be an integer between 0 and 5000"
        }
        let flags: CGEventFlags
        switch clickModifierFlags(args["key"]) {
        case .failure(let message): return message
        case .success(let value): flags = value
        }
        guard coordinateClick(target, at: point, button: button, count: count, duration: duration, flags: flags) else {
            return "error: click could not be delivered completely; verify before retrying"
        }
        return "click sent; verify the result"
    case "window_scroll":
        let direction = (args["direction"] as? String) ?? ""
        if args["pixels"] != nil && args["amount"] != nil { return "error: provide pixels or amount, not both" }
        let amount = strictInputInteger(args["amount"]) ?? 5
        guard args["amount"] == nil || (strictInputInteger(args["amount"]) != nil && (1...100).contains(amount)) else {
            return "error: amount must be an integer between 1 and 100"
        }
        var dx: Int32 = 0, dy: Int32 = 0
        switch direction {
        case "up", "u": dy = 1
        case "down", "d": dy = -1
        case "left", "l": dx = 1
        case "right", "r": dx = -1
        default: return "error: invalid scroll direction"
        }
        if let raw = args["pixels"] {
            guard let pixels = strictInputInteger(raw), pixels > 0, pixels <= 100_000 else {
                return "error: pixels must be an integer between 1 and 100000"
            }
            guard coordinatePixelScroll(target, at: point, dx: dx * Int32(pixels), dy: dy * Int32(pixels)) else {
                return "error: scroll could not be delivered; verify before retrying"
            }
        } else if !backgroundScroll(target, at: point, dx: dx, dy: dy, steps: amount) {
            return "error: scroll could not be delivered"
        }
        return "scroll sent; verify the result"
    case "window_drag":
        guard let destination = coordinatePoint(args["to_x"], args["to_y"], capture: capture) else {
            return "error: drag destination is outside the captured window"
        }
        guard coordinateDrag(target, from: point, to: destination) else { return "error: drag could not be delivered" }
        return "drag sent; verify the result"
    default: return "error: unsupported window action"
    }
}

private func clickModifierFlags(_ raw: Any?) -> Result<CGEventFlags, String> {
    guard let raw else { return .success([]) }
    guard let text = raw as? String, !text.isEmpty else { return .failure("error: invalid click modifier") }
    var flags: CGEventFlags = []
    for key in text.lowercased().split(separator: "+", omittingEmptySubsequences: false) {
        switch key {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option": flags.insert(.maskAlternate)
        default: return .failure("error: unsupported click modifier")
        }
    }
    return .success(flags)
}

private func coordinateClick(_ target: WindowTarget, at point: CGPoint, button: String, count: Int, duration: Int,
                             flags: CGEventFlags) -> Bool {
    let spec: (CGMouseButton, CGEventType, CGEventType, Int64)
    switch button.lowercased() {
    case "left", "l": spec = (.left, .leftMouseDown, .leftMouseUp, 0)
    case "right", "r": spec = (.right, .rightMouseDown, .rightMouseUp, 1)
    case "middle", "m": spec = (.center, .otherMouseDown, .otherMouseUp, 2)
    default: return false
    }
    guard SkyLight.available, let source = agentEventSource(), targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return false }
    clickGroupCounter += 1
    let group = clickGroupCounter
    CursorOverlay.shared.press(at: point)
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        move.flags = flags
        SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: point,
                           clickState: 0, button: 0, subtype: 3, groupID: group)
    }
    usleep(12_000)
    for i in 1...count {
        guard let down = CGEvent(mouseEventSource: source, mouseType: spec.1, mouseCursorPosition: point, mouseButton: spec.0),
              let up = CGEvent(mouseEventSource: source, mouseType: spec.2, mouseCursorPosition: point, mouseButton: spec.0) else { return false }
        down.flags = flags; up.flags = flags
        guard PendingInput.begin({
            guard targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return false }
            SkyLight.postMouse(down, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: point,
                               clickState: Int64(i), button: spec.3, subtype: 3, groupID: group)
            return true
        }, release: {
            SkyLight.postMouse(up, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: point,
                               clickState: Int64(i), button: spec.3, subtype: 3, groupID: group)
        }) else { return false }
        if duration > 0 { usleep(useconds_t(duration * 1000)) }
        PendingInput.finish()
        if i < count { usleep(80_000) }
    }
    return true
}

private func coordinatePixelScroll(_ target: WindowTarget, at point: CGPoint, dx: Int32, dy: Int32) -> Bool {
    guard SkyLight.available, let source = agentEventSource(), let post = SkyLight.postToPid,
          let setField = SkyLight.setIntField, let setWindowLocation = SkyLight.setWindowLocation,
          targetIsFrontmost(pid: target.pid, windowID: target.wid),
          let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
    else { return false }
    CursorOverlay.shared.show(at: point)
    clickGroupCounter += 1
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: point,
                           clickState: 0, button: 0, subtype: 3, groupID: clickGroupCounter)
    }
    usleep(12_000)
    wheel.location = point
    let pointer = Unmanaged.passUnretained(wheel).toOpaque()
    setWindowLocation(pointer, CGPoint(x: point.x - target.origin.x, y: point.y - target.origin.y))
    for field: UInt32 in [51, 91, 92] { setField(pointer, field, Int64(target.wid)) }
    setField(pointer, 40, Int64(target.pid))
    guard targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return false }
    post(target.pid, pointer)
    return true
}

/// Always release a sent down event to the same window, even if focus changes.
private func coordinateDrag(_ target: WindowTarget, from start: CGPoint, to end: CGPoint) -> Bool {
    guard SkyLight.available, let source = agentEventSource(),
          let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left),
          targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return false }
    clickGroupCounter += 1
    let group = clickGroupCounter
    CursorOverlay.shared.press(at: start)
    var last = start
    guard PendingInput.begin({
        guard targetIsFrontmost(pid: target.pid, windowID: target.wid) else { return false }
        SkyLight.postMouse(down, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: start, clickState: 1, button: 0, subtype: 3, groupID: group)
        return true
    }, release: {
        up.location = last
        SkyLight.postMouse(up, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: last, clickState: 1, button: 0, subtype: 0, groupID: group)
    }) else { return false }
    var complete = true
    for i in 1...24 {
        guard targetIsFrontmost(pid: target.pid, windowID: target.wid) else { complete = false; break }
        let t = Double(i) / 24
        let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        guard let move = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: point, mouseButton: .left) else { complete = false; break }
        guard PendingInput.update({
            SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin, screen: point, clickState: 1, button: 0, subtype: 0, groupID: group)
            last = point
        }) else { complete = false; break }
        if i % 4 == 0 { CursorOverlay.shared.glide(at: point) }
        usleep(15_000)
    }
    PendingInput.finish()
    return complete
}
