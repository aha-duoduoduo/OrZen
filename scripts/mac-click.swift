// swiftc -O -o build/mac-click scripts/mac-click.swift
// build/mac-click <pid> <window-x> <window-y> [cmd|shift]: a left click at a point of the process's
// largest window (points from its top-left), with a modifier held, sent through SkyLight to that
// process only, as mac-scroll sends its scrolling. Nothing comes forward; the pointer stays.
import CoreGraphics
import Foundation

let arguments = CommandLine.arguments
guard arguments.count >= 4, let pid = pid_t(arguments[1]), let wx = Double(arguments[2]), let wy = Double(arguments[3]) else {
    FileHandle.standardError.write("用法：mac-click <pid> <窗口内 x> <窗口内 y> [cmd|shift]\n".data(using: .utf8)!)
    exit(64)
}
let flags: CGEventFlags = arguments.count > 4 ? (arguments[4] == "cmd" ? .maskCommand : arguments[4] == "shift" ? .maskShift : []) : []
let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
    .compactMap { info -> (number: Int, bounds: CGRect)? in
        guard let number = info[kCGWindowNumber as String] as? Int, let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw) else { return nil }
        return (number, bounds)
    }
    .sorted { $0.bounds.width * $0.bounds.height > $1.bounds.width * $1.bounds.height }
guard let window = windows.first else { exit(1) }
let point = CGPoint(x: window.bounds.minX + wx, y: window.bounds.minY + wy)

typealias PostFn = @convention(c) (pid_t, CGEvent) -> Void
typealias SetIntFn = @convention(c) (CGEvent, UInt32, Int64) -> Void
typealias SetLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
guard let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
      let postSymbol = dlsym(sky, "SLEventPostToPid"), let setIntSymbol = dlsym(sky, "SLEventSetIntegerValueField"),
      let setLocationSymbol = dlsym(sky, "CGEventSetWindowLocation") else { exit(1) }
let slPost = unsafeBitCast(postSymbol, to: PostFn.self)
let slSetInt = unsafeBitCast(setIntSymbol, to: SetIntFn.self)
let slSetLocation = unsafeBitCast(setLocationSymbol, to: SetLocationFn.self)
let targetPID: UInt32 = 40, windowField: UInt32 = 51, windowUnder: UInt32 = 91, windowHandling: UInt32 = 92

func post(_ type: CGEventType) {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { return }
    event.flags = flags
    event.setIntegerValueField(.mouseEventClickState, value: 1)
    slSetInt(event, targetPID, Int64(pid))
    slSetInt(event, windowField, Int64(window.number))
    slSetInt(event, windowUnder, Int64(window.number))
    slSetInt(event, windowHandling, Int64(window.number))
    slSetLocation(event, CGPoint(x: wx, y: wy))
    slPost(pid, event)
}
post(.leftMouseDown)
usleep(60_000)
post(.leftMouseUp)
print("clicked at \(wx),\(wy) with \(arguments.count > 4 ? arguments[4] : "no key")")
