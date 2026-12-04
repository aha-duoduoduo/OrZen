// swiftc -O -o build/mac-window-trace scripts/mac-window-trace.swift
// build/mac-window-trace <window-id> <seconds>: reads where the window server has the window about every
// millisecond (CGWindowListCopyWindowInfo takes about 1.3 ms) and prints how often the place changed
// and how often it went back against the move's direction, then each place with its time in ms. A
// drag that fights another mechanism shows as jumps back: the settings window as a child of the main
// window went 576 654 576 693 576 732 576 836 (2026-12-04). Start it, then drag the window (UCU's
// `drag` with foreground puts the pointer back). Other moves within the time count too: UCU moves a
// background app's windows aside, so read the path, not only the totals.
import CoreGraphics
import Foundation

let arguments = CommandLine.arguments
guard arguments.count == 3, let id = CGWindowID(arguments[1]), let seconds = Double(arguments[2]) else {
    FileHandle.standardError.write("用法：mac-window-trace <窗口号> <秒>\n".data(using: .utf8)!)
    exit(64)
}

func origin() -> CGPoint? {
    guard let info = (CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]])?.first,
          let bounds = info[kCGWindowBounds as String].flatMap({ CGRect(dictionaryRepresentation: $0 as! CFDictionary) })
    else { return nil }
    return bounds.origin
}

var places: [(ms: Double, at: CGPoint)] = []
let start = Date()
while Date().timeIntervalSince(start) < seconds {
    if let at = origin(), at != places.last?.at { places.append((Date().timeIntervalSince(start) * 1000, at)) }
}
guard let first = places.first, let last = places.last, places.count > 1 else {
    print("没有移动")
    exit(0)
}
let horizontal = abs(last.at.x - first.at.x) >= abs(last.at.y - first.at.y)
func along(_ p: CGPoint) -> Double { horizontal ? p.x : p.y }
let direction: Double = along(last.at) >= along(first.at) ? 1 : -1
let back = zip(places, places.dropFirst()).filter { (along($1.at) - along($0.at)) * direction < 0 }.count
print("位置变化 \(places.count - 1) 次，往回跳 \(back) 次，共移动 \(Int(along(last.at) - along(first.at))) 点（\(horizontal ? "横向" : "纵向")）")
print(places.map { "\(Int(along($0.at)))@\(Int($0.ms))" }.joined(separator: " "))
