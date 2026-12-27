import Foundation
import os

/// How long each step took from the finger lifting to the words sent (or left in the field), in the
/// device's log: only times, never words. On a phone, closing the microphone and a custom service's
/// own wait depend on the device and the network, and no simulator shows them.
final class VoiceClock: @unchecked Sendable {
    enum Step: CaseIterable { case told, closed, final, sent }

    private static let logger = Logger(subsystem: "OrZen", category: "voice")
    private let lock = NSLock()
    private let start = ContinuousClock.now
    private let spoken: Duration
    private var marks: [Step: Duration] = [:]

    init(listeningSince: ContinuousClock.Instant) { spoken = listeningSince.duration(to: start) }

    /// Written once every step is in: the microphone may close after the words are sent.
    func mark(_ step: Step) {
        let line: String? = lock.withLock {
            guard marks[step] == nil else { return nil }
            marks[step] = start.duration(to: .now)
            guard marks.count == Step.allCases.count else { return nil }
            return "spoken \(Self.ms(spoken)) ms; after release: recognition told \(at(.told)), microphone closed \(at(.closed)), final words \(at(.final)), sent \(at(.sent)) ms"
        }
        if let line { Self.logger.notice("\(line, privacy: .public)") }
    }

    private func at(_ step: Step) -> Int { Self.ms(marks[step] ?? .zero) }

    private static func ms(_ duration: Duration) -> Int { Int(duration / .milliseconds(1)) }
}
