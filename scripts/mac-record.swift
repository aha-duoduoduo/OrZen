// swiftc -O -o build/mac-record scripts/mac-record.swift
// build/mac-record <window-id> <seconds> <out.mov>: records one window, and nothing around it, at 60 frames
// a second, through ScreenCaptureKit; `ffmpeg -i out.mov -vf fps=60 f%03d.png` splits it into frames.
import AppKit
import AVFoundation
import ScreenCaptureKit

// A connection to the window server, which ScreenCaptureKit needs and a command line tool lacks.
_ = NSApplication.shared

final class Done: NSObject, SCRecordingOutputDelegate, @unchecked Sendable {
    nonisolated(unsafe) var isWritten = false
    func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) { isWritten = true }
    func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: any Error) {
        FileHandle.standardError.write("recording failed: \(error)\n".data(using: .utf8)!)
    }
}

let arguments = CommandLine.arguments
guard arguments.count == 4, let id = UInt32(arguments[1]), let seconds = Double(arguments[2]) else {
    FileHandle.standardError.write("用法：winrec <窗口号> <秒> <输出.mov>\n".data(using: .utf8)!)
    exit(64)
}
let out = URL(fileURLWithPath: arguments[3])
try? FileManager.default.removeItem(at: out)
let done = Done()

let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
guard let window = content.windows.first(where: { $0.windowID == id }) else {
    FileHandle.standardError.write("没有这个窗口\n".data(using: .utf8)!)
    exit(1)
}
let configuration = SCStreamConfiguration()
configuration.width = Int(window.frame.width) * 2
configuration.height = Int(window.frame.height) * 2
configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
configuration.showsCursor = false
let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: configuration, delegate: nil)
let recording = SCRecordingOutputConfiguration()
recording.outputURL = out
recording.outputFileType = .mov
recording.videoCodecType = .h264
try stream.addRecordingOutput(SCRecordingOutput(configuration: recording, delegate: done))
try await stream.startCapture()
try await Task.sleep(for: .seconds(seconds))
try await stream.stopCapture()
// The file is written after the capture has stopped: leaving at once left none (macOS 27.2).
for _ in 0..<50 where !done.isWritten { try await Task.sleep(for: .milliseconds(100)) }
guard done.isWritten else { FileHandle.standardError.write("没有录成\n".data(using: .utf8)!); exit(1) }
print("recorded \(seconds) s of window \(id)")
