import Darwin
import Foundation
import os

/// Timings checked against `docs/app-architecture.md`, in the unified log:
/// `log stream --predicate 'subsystem == "<the app's bundle id>"'`.
enum Perf {
    static let log = Logger(subsystem: Identity.bundleID, category: "perf")
    static let signposter = OSSignposter(subsystem: Identity.bundleID, category: .pointsOfInterest)

    /// Seconds since this process started, from the kernel's record of its launch.
    static func sinceLaunch() -> Double {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return 0 }
        let start = info.kp_proc.p_un.__p_starttime
        let started = Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
        return Date().timeIntervalSince1970 - started
    }

    static func milliseconds(since start: ContinuousClock.Instant) -> Double {
        let elapsed = ContinuousClock.now - start
        return Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
    }
}
