import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
func point(_ x: String, _ y: String) -> CGPoint { CGPoint(x: Double(x)!, y: Double(y)!) }
switch args[1] {
case "front":
    let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    let p = CGEvent(source: nil)?.location ?? .zero
    print("\(pid) \(p.x) \(p.y)")
case "restore":
    let pid = pid_t(args[2])!
    NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
    CGWarpMouseCursorPosition(point(args[3], args[4]))
case "window":
    let pid = Int(args[2])!
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
    if let window = list.first(where: { ($0[kCGWindowOwnerPID as String] as? Int) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }),
       let id = window[kCGWindowNumber as String] as? Int { print(id) }
case "click":
    let p = point(args[2], args[3])
    for kind in [CGEventType.leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(40000)
    }
case "key":
    let key = CGKeyCode(args[2])!
    let event = CGEvent(keyboardEventSource:nil,virtualKey:key,keyDown:args[3]=="down")
    if key == 49 {
        var value: UInt16 = 32
        withUnsafePointer(to: &value) { event?.keyboardSetUnicodeString(stringLength:1,unicodeString:$0) }
    }
    event?.post(tap:.cghidEventTap)
case "type":
    let units = Array(args[2].utf16)
    for unit in units {
        for down in [true,false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
            var value = unit
            withUnsafePointer(to: &value) { event?.keyboardSetUnicodeString(stringLength: 1, unicodeString: $0) }
            event?.post(tap: .cghidEventTap)
        }
        usleep(15000)
    }
default: exit(2)
}
