// Scrolls an app's window as a trackpad does, without moving the pointer or bringing the app
// forward: continuous pixel scroll events, one a frame at 60 Hz, with the began, changed and
// ended phases. Positive pixels scroll toward the top. The events carry the target process and
// window and go through SkyLight's per-process channel, as UCU (~/Documents/Universal_computer_use,
// internal/macos/input.m) sends them: AppKit ignores scroll events posted through the public one.
//
//   swiftc -O -o build/mac-scroll scripts/mac-scroll.swift
//   build/mac-scroll <pid> <pixels per frame> <seconds> [times.json]
//
// MAC_SCROLL_AT="x,y" lands the events there instead, in points from the window's top left (the
// sidebar's top, its mark); MAC_SCROLL_AXIS=x scrolls sideways, positive toward the left edge.
//
// With a file, it writes when the scrolling started and ended, in seconds of the wall clock and
// of CACurrentMediaTime, the clock of the apps' frame records.
import CoreGraphics
import Foundation
import QuartzCore

let arguments = CommandLine.arguments
guard arguments.count >= 4, let pid = pid_t(arguments[1]), let perFrame = Int32(arguments[2]), let seconds = Double(arguments[3]) else {
    FileHandle.standardError.write("用法：mac-scroll <pid> <每帧像素> <秒数>\n".data(using: .utf8)!)
    exit(64)
}

// The process's largest window on screen; the events land in its middle, a little right of
// center, where the transcript is.
let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
    .filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
    .compactMap { info -> (number: Int, bounds: CGRect)? in
        guard let number = info[kCGWindowNumber as String] as? Int,
              let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw) else { return nil }
        return (number, bounds)
    }
    .sorted { $0.bounds.width * $0.bounds.height > $1.bounds.width * $1.bounds.height }
guard let window = windows.first else {
    FileHandle.standardError.write("这个进程没有显示在屏幕上的窗口\n".data(using: .utf8)!)
    exit(1)
}
let at = ProcessInfo.processInfo.environment["MAC_SCROLL_AT"]?.split(separator: ",").compactMap { Double($0) }
let point = at?.count == 2 ? CGPoint(x: window.bounds.minX + at![0], y: window.bounds.minY + at![1])
    : CGPoint(x: window.bounds.minX + window.bounds.width * 0.6, y: window.bounds.minY + window.bounds.height * 0.5)
let sideways = ProcessInfo.processInfo.environment["MAC_SCROLL_AXIS"] == "x"

typealias PostFn = @convention(c) (pid_t, CGEvent) -> Void
typealias SetIntFn = @convention(c) (CGEvent, UInt32, Int64) -> Void
typealias SetLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
guard let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
      let postSymbol = dlsym(sky, "SLEventPostToPid"), let setIntSymbol = dlsym(sky, "SLEventSetIntegerValueField"),
      let setLocationSymbol = dlsym(sky, "CGEventSetWindowLocation") else {
    FileHandle.standardError.write("这台 Mac 上没有 SkyLight 的事件通道\n".data(using: .utf8)!)
    exit(1)
}
let slPost = unsafeBitCast(postSymbol, to: PostFn.self)
let slSetInt = unsafeBitCast(setIntSymbol, to: SetIntFn.self)
let slSetLocation = unsafeBitCast(setLocationSymbol, to: SetLocationFn.self)
// Raw event fields: the process the event is for, its window, the window under the pointer
// and the one that handles it.
let targetPID: UInt32 = 40, windowField: UInt32 = 51, windowUnder: UInt32 = 91, windowHandling: UInt32 = 92

func post(_ pixels: Int32, phase: Int64) {
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: sideways ? 0 : pixels, wheel2: sideways ? pixels : 0, wheel3: 0) else { return }
    event.flags = []
    event.location = point
    event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
    event.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
    slSetInt(event, targetPID, Int64(pid))
    slSetInt(event, windowField, Int64(window.number))
    slSetInt(event, windowUnder, Int64(window.number))
    slSetInt(event, windowHandling, Int64(window.number))
    slSetLocation(event, CGPoint(x: point.x - window.bounds.minX, y: point.y - window.bounds.minY))
    slPost(pid, event)
}

let frames = Int(seconds * 60)
let startWall = Date().timeIntervalSince1970, startMedia = CACurrentMediaTime()
let start = DispatchTime.now().uptimeNanoseconds
for frame in 0..<frames {
    let due = start + UInt64(frame) * 16_666_667
    while DispatchTime.now().uptimeNanoseconds < due { usleep(500) }
    post(perFrame, phase: frame == 0 ? 1 : 2)
}
post(0, phase: 4)
if arguments.count > 4 {
    let times = ["startWall": startWall, "startMedia": startMedia, "endWall": Date().timeIntervalSince1970, "endMedia": CACurrentMediaTime()]
    try? JSONSerialization.data(withJSONObject: times).write(to: URL(fileURLWithPath: arguments[4]))
}
print("滚动了 \(frames) 帧，共 \(Int(perFrame) * frames) 像素")
