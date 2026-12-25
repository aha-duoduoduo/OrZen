// Helpers for working the Mac test copy from a script without bringing it forward (the cards checks,
// scripts/mac-cards-check.sh, and the glass shots of the demo), which run with the user away:
//   stage backdrop <window number> <picture>   a borderless window over everything, 240 points bigger
//       than that window on every side, showing the part of <picture> that would be behind it if the
//       picture filled the screen; prints its window number and stays until the process ends. Bring the
//       app forward after it, so its window sits right over the backdrop and its glass shows the given
//       wallpaper, not the user's desktop, which is left as it was.
//   stage press <pid> <label>        presses the first element with that title or description (a label
//                                    ending in * matches any that starts with the rest)
//   stage windows <pid>              that app's windows, front to back: number x y width height title
//   stage room <width> <height>      where a window that big shows without covering anyone's: x y width
//                                    height (points, bottom left) on the screen that fits the most of it,
//                                    of those with no window filling them; nothing when all have one
//   stage frontpid                   the front app's process number
//   stage front <pid>                brings that running process forward. Never `open -b`: with two builds
//                                    of the test copy on the Mac, it started the other one, without the
//                                    demo arguments, on the user's own Host (2026-12-06).
//   stage type <pid> <text>          puts the text in the focused text area
//   stage frame <window number>      prints the window's bounds: x y width height (points, top left)
//   stage look <light|dark>          the test copy's look switched as settings would switch it (a test
//                                    hook of the test build), with no window brought forward
//   stage doubleclick <x> <y>        a real double click there (points, top left); the pointer goes back
import AppKit
import ApplicationServices

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(1)
}

func bounds(_ number: Int) -> CGRect {
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(number)) as? [[String: Any]] ?? []
    guard let info = list.first, let dict = info[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: dict) else { fail("没有窗口 \(number)") }
    return rect
}

func find(_ element: AXUIElement, _ label: String, depth: Int = 0) -> AXUIElement? {
    for attribute in [kAXTitleAttribute, kAXDescriptionAttribute] {
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
           let text = value as? String,
           label.hasSuffix("*") ? text.hasPrefix(label.dropLast()) : text == label { return element }
    }
    guard depth < 40 else { return nil }
    var children: CFTypeRef?
    AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children)
    for child in (children as? [AXUIElement]) ?? [] {
        if let found = find(child, label, depth: depth + 1) { return found }
    }
    return nil
}

func backdrop(_ number: Int, _ path: String) {
    guard let picture = NSImage(contentsOfFile: path)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("读不了 \(path)") }
    let target = bounds(number).insetBy(dx: -240, dy: -240)
    let primary = NSScreen.screens[0].frame.height
    let cocoa = CGRect(x: target.minX, y: primary - target.maxY, width: target.width, height: target.height)
    let middle = CGPoint(x: cocoa.midX, y: cocoa.midY)
    guard let screen = NSScreen.screens.first(where: { $0.frame.contains(middle) }) else { fail("窗口不在任何屏幕上") }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let window = NSWindow(contentRect: cocoa, styleMask: .borderless, backing: .buffered, defer: false)
    window.hasShadow = false
    window.isOpaque = true
    let s = screen.frame
    let size = CGSize(width: picture.width, height: picture.height)
    let scale = max(s.width / size.width, s.height / size.height)
    let drawn = CGSize(width: size.width * scale, height: size.height * scale)
    let content = NSView(frame: CGRect(origin: .zero, size: cocoa.size))
    content.wantsLayer = true
    content.layer?.backgroundColor = NSColor.black.cgColor
    let layer = CALayer()
    layer.frame = CGRect(x: s.midX - drawn.width / 2 - cocoa.minX, y: s.midY - drawn.height / 2 - cocoa.minY,
                         width: drawn.width, height: drawn.height)
    layer.contents = picture
    content.layer?.addSublayer(layer)
    window.contentView = content
    window.orderFrontRegardless()
    print(window.windowNumber)
    fflush(stdout)
    app.run()
}

let args = CommandLine.arguments.dropFirst()
switch args.first {
case "backdrop" where args.count >= 3:
    backdrop(Int(args[2])!, args[3])
case "press" where args.count == 3:
    let app = AXUIElementCreateApplication(pid_t(args[2])!)
    guard let element = find(app, args[3]) else { fail("找不到“\(args[3])”") }
    AXUIElementPerformAction(element, kAXPressAction as CFString)
case "type" where args.count == 3:
    let app = AXUIElementCreateApplication(pid_t(args[2])!)
    var focused: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focused)
    guard let field = focused else { fail("没有在输入的地方") }
    AXUIElementSetAttributeValue(field as! AXUIElement, kAXValueAttribute as CFString, args[3] as CFTypeRef)
case "windows" where args.count == 2:
    func windows(_ option: CGWindowListOption) -> [[String: Any]] {
        (CGWindowListCopyWindowInfo([option], kCGNullWindowID) as? [[String: Any]] ?? [])
            .filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(args[2])! && ($0[kCGWindowLayer as String] as? Int) == 0 }
    }
    let shown = windows(.optionOnScreenOnly)
    for info in shown.isEmpty ? windows(.optionAll) : shown {
        let r = CGRect(dictionaryRepresentation: info[kCGWindowBounds as String] as! NSDictionary)!
        print(info[kCGWindowNumber as String] as! Int, Int(r.minX), Int(r.minY), Int(r.width), Int(r.height), info[kCGWindowName as String] as? String ?? "")
    }
case "room" where args.count == 3:
    let primary = NSScreen.screens[0].frame.height
    let filled = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
        .filter { $0[kCGWindowLayer as String] as? Int == 0 }
        .compactMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }
        .map { CGRect(x: $0.minX, y: primary - $0.maxY, width: $0.width, height: $0.height) }
    let fits = NSScreen.screens.filter { screen in !filled.contains { $0.contains(screen.frame) } }.map { screen in
        let area = screen.visibleFrame, size = CGSize(width: min(Double(args[2])!, area.width), height: min(Double(args[3])!, area.height))
        return CGRect(x: area.midX - size.width / 2, y: area.maxY - size.height, width: size.width, height: size.height).integral
    }
    if let best = fits.max(by: { $0.width * $0.height < $1.width * $1.height }) {
        print(Int(best.minX), Int(best.minY), Int(best.width), Int(best.height))
    }
case "frontpid" where args.count == 1:
    print(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
case "front" where args.count == 2:
    let script = "tell application \"System Events\" to set frontmost of (first process whose unix id is \(args[2])) to true"
    var error: NSDictionary?
    NSAppleScript(source: script)?.executeAndReturnError(&error)
    if let error { fail("\(error)") }
case "look" where args.count == 2:
    DistributedNotificationCenter.default().postNotificationName(.init("orzen.test.appearance"), object: args[2], userInfo: nil, deliverImmediately: true)
case "frame" where args.count == 2:
    let r = bounds(Int(args[2])!)
    print(Int(r.minX), Int(r.minY), Int(r.width), Int(r.height))
case "doubleclick" where args.count == 3:
    let point = CGPoint(x: Double(args[2])!, y: Double(args[3])!)
    let back = CGEvent(source: nil)?.location ?? point
    for click in 1...2 {
        for type in [CGEventType.leftMouseDown, .leftMouseUp] {
            let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            event?.post(tap: .cghidEventTap)
            usleep(40_000)
        }
    }
    usleep(200_000)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: back, mouseButton: .left)?.post(tap: .cghidEventTap)
default:
    fail("用法见文件开头")
}
