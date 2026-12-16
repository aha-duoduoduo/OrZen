// Takes one window of the Mac test copy, by its window number, without bringing it forward: a
// still (PNG, transparent outside the window's corners, no shadow) or a clip (MP4, H.264).
//   window shot <window number> <file.png> [over <backdrop window number>]
//   window record <window number> <seconds> <file.mp4> [frames per second, 30] [over <backdrop window number>]
// ScreenCaptureKit takes the window's own picture, so other windows over it do not show. Taken
// alone, a window's glass is its flat tint: what is behind it is not in the picture (macOS 27.2,
// 2026-12-06). With `over`, it takes the screen where the window is, with only the backdrop and that
// app's windows in it, so the glass shows the backdrop as it does on screen.
import AppKit
import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit
import UniformTypeIdentifiers

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(1)
}

func window(_ number: CGWindowID) async throws -> SCWindow {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    guard let found = content.windows.first(where: { $0.windowID == number }) else { fail("没有窗口 \(number)") }
    return found
}

func configuration(for window: SCWindow, scale: CGFloat) -> SCStreamConfiguration {
    let configuration = SCStreamConfiguration()
    configuration.width = Int(window.frame.width * scale)
    configuration.height = Int(window.frame.height * scale)
    configuration.ignoreShadowsSingleWindow = true
    configuration.showsCursor = false
    configuration.capturesAudio = false
    return configuration
}

// The filter and its settings: the window alone, or the screen under it with the backdrop.
func source(_ number: CGWindowID, over backdrop: CGWindowID?) async throws -> (SCContentFilter, SCStreamConfiguration) {
    let target = try await window(number)
    guard let backdrop else {
        let filter = SCContentFilter(desktopIndependentWindow: target)
        return (filter, configuration(for: target, scale: CGFloat(filter.pointPixelScale)))
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let under = content.windows.first(where: { $0.windowID == backdrop }) else { fail("没有垫底窗口 \(backdrop)") }
    guard let display = content.displays.first(where: { $0.frame.contains(CGPoint(x: target.frame.midX, y: target.frame.midY)) }) else { fail("窗口不在任何屏幕上") }
    // All of the app's windows (Settings sits over the main window), over the backdrop.
    let own = content.windows.filter { $0.owningApplication?.processID == target.owningApplication?.processID }
    let filter = SCContentFilter(display: display, including: [under] + own)
    let settings = configuration(for: target, scale: CGFloat(filter.pointPixelScale))
    settings.sourceRect = target.frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
    return (filter, settings)
}

func shot(_ number: CGWindowID, to path: String, over backdrop: CGWindowID?) async throws {
    let (filter, settings) = try await source(number, over: backdrop)
    settings.pixelFormat = kCVPixelFormatType_32BGRA
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: settings)
    guard let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("写不了 \(path)") }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { fail("写不了 \(path)") }
}

final class Recorder: NSObject, SCStreamOutput {
    let writer: AVAssetWriter
    let input: AVAssetWriterInput
    var started = false

    init(path: String, width: Int, height: Int) throws {
        try? FileManager.default.removeItem(atPath: path)
        writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: path), fileType: .mp4)
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: width * height * 8, AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel]
        ])
        input.expectsMediaDataInRealTime = true
        writer.add(input)
        writer.startWriting()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, buffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        if !started {
            writer.startSession(atSourceTime: buffer.presentationTimeStamp)
            started = true
        }
        if input.isReadyForMoreMediaData { input.append(buffer) }
    }
}

func record(_ number: CGWindowID, seconds: Double, to path: String, rate: Int, over backdrop: CGWindowID?) async throws {
    let (filter, settings) = try await source(number, over: backdrop)
    // H.264 wants even sizes.
    settings.width -= settings.width % 2
    settings.height -= settings.height % 2
    settings.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(rate))
    settings.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    settings.backgroundColor = .black
    let recorder = try Recorder(path: path, width: settings.width, height: settings.height)
    let stream = SCStream(filter: filter, configuration: settings, delegate: nil)
    try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
    try await stream.startCapture()
    try await Task.sleep(for: .seconds(seconds))
    try await stream.stopCapture()
    recorder.input.markAsFinished()
    await recorder.writer.finishWriting()
    if recorder.writer.status != .completed { fail("录像没写完：\(recorder.writer.error?.localizedDescription ?? "")") }
}

// ScreenCaptureKit needs the connection to the window server an app has.
_ = NSApplication.shared
var arguments = CommandLine.arguments.dropFirst().map { $0 }
var backdrop: CGWindowID?
if let at = arguments.firstIndex(of: "over"), at + 1 < arguments.count {
    backdrop = CGWindowID(arguments[at + 1])
    arguments.removeSubrange(at...(at + 1))
}
do {
    switch (arguments.first, arguments.count) {
    case ("shot", 3):
        guard let number = CGWindowID(arguments[1]) else { fail("窗口号不对") }
        try await shot(number, to: arguments[2], over: backdrop)
    case ("record", 4), ("record", 5):
        guard let number = CGWindowID(arguments[1]), let seconds = Double(arguments[2]) else { fail("窗口号或秒数不对") }
        try await record(number, seconds: seconds, to: arguments[3], rate: arguments.count == 5 ? Int(arguments[4]) ?? 30 : 30, over: backdrop)
    default:
        fail("用法：window shot <窗口号> <文件.png> | window record <窗口号> <秒数> <文件.mp4> [每秒帧数]，都可以加 over <垫底窗口号>")
    }
} catch {
    fail("\(error)")
}
