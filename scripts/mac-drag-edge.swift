// Drags the right edge of an app's largest window with the real pointer, `dx` points in over
// half the time and back out, 120 steps a second, then puts the pointer back; prints when the drag
// began and ended in CACurrentMediaTime, the clock of `-OrZenMotionRecord`'s frame records. A live
// resize from the pointer goes another way through AppKit than setFrame from the app: only this
// one showed tables redrawn whole at each step (2026-12-04). It takes the pointer, so it runs only
// while the user is away from the Mac.
//
//   swiftc -O -o build/mac-drag-edge scripts/mac-drag-edge.swift
//   build/mac-drag-edge <pid> <seconds> <dx>
import CoreGraphics
import Foundation
import QuartzCore
let a = CommandLine.arguments
guard a.count == 4, let pid = pid_t(a[1]), let seconds = Double(a[2]), let dx = Double(a[3]) else {
    FileHandle.standardError.write("用法：mac-drag-edge <pid> <秒数> <像素>\n".data(using: .utf8)!)
    exit(64)
}
let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
    .compactMap { info -> CGRect? in (info[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }
    .sorted { $0.width * $0.height > $1.width * $1.height }
guard let bounds = windows.first else { FileHandle.standardError.write("这个进程没有显示在屏幕上的窗口\n".data(using: .utf8)!); exit(1) }
let saved = CGEvent(source: nil)!.location
let source = CGEventSource(stateID: .hidSystemState)
func post(_ type: CGEventType, _ p: CGPoint) { CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap) }
let start = CGPoint(x: bounds.maxX - 1, y: bounds.midY)
post(.mouseMoved, start); usleep(150_000)
post(.leftMouseDown, start); usleep(120_000)
let began = CACurrentMediaTime()
let steps = Int(seconds * 120)
for step in 1...steps {
    let t = Double(step) / Double(steps)
    let offset = dx * (1 - cos(t * 2 * .pi)) / 2
    post(.leftMouseDragged, CGPoint(x: start.x - offset, y: start.y))
    usleep(useconds_t(1_000_000 / 120))
}
let ended = CACurrentMediaTime()
post(.leftMouseUp, start); usleep(100_000)
post(.mouseMoved, saved)
print(began, ended)
