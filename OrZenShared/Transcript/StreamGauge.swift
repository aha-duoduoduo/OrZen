import Foundation

/// How hot the device is and whether it saves power, as a line of the log says it: both slow the
/// whole phone down, so a slow flight or answer is read with them.
enum DeviceHeat {
    static var note: String {
        let heat = switch ProcessInfo.processInfo.thermalState {
        case .nominal: "nominal"
        case .fair: "fair"
        case .serious: "serious"
        case .critical: "critical"
        @unknown default: "unknown"
        }
        return "heat=\(heat) lowPower=\(ProcessInfo.processInfo.isLowPowerModeEnabled ? 1 : 0)"
    }
}

/// How evenly an arriving answer was shown: the time between one step of its words and the next,
/// while more had already arrived, and what each step took to build and to show. One line of the
/// log an answer, as its last words show.
@MainActor
final class StreamGauge {
    private var answer: String?
    private var out = 0
    private var last: CFTimeInterval = 0
    private var waited = false
    private var gaps: [Double] = [], builds: [Double] = [], mains: [Double] = []

    /// A build is on screen: `out` of the answer shows, `waiting` units of it have arrived and not shown.
    func shown(_ id: String, out: Int, waiting: Int, build: Double, main: Double, rows: Int) {
        let now = ProcessInfo.processInfo.systemUptime
        if answer != id {
            answer = id
            self.out = 0
            waited = false
            gaps = []; builds = []; mains = []
        }
        guard out != self.out else { return }
        if waited { gaps.append((now - last) * 1000) }
        self.out = out
        last = now
        waited = waiting > 0
        builds.append(build)
        mains.append(main)
        guard waiting == 0, gaps.count >= 8 else { return }
        #if ORZEN_TEST_HOOKS
        ScaleProbe.answered(gaps: gaps, builds: builds, mains: mains)
        #endif
        Perf.log.info("answer shown steps=\(self.builds.count) gap \(Self.spread(self.gaps), privacy: .public) build \(Self.spread(self.builds), privacy: .public) main \(Self.spread(self.mains), privacy: .public) rows=\(rows) \(DeviceHeat.note, privacy: .public)")
        gaps = []; builds = []; mains = []
    }

    private static func spread(_ values: [Double]) -> String {
        let sorted = values.sorted()
        guard let most = sorted.last else { return "-" }
        func at(_ share: Double) -> Double { sorted[min(sorted.count - 1, Int(Double(sorted.count) * share))] }
        return String(format: "p50=%.0f p95=%.0f max=%.0f", at(0.5), at(0.95), most)
    }
}
