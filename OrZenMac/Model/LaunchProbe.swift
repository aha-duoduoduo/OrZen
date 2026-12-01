import AppKit
import Foundation

extension Perf {
    /// `-OrZenLaunchProbe <file>`: append the time to the first frame to the file and quit, so
    /// `scripts/mac-launch-time.sh` can launch the app many times in a row.
    @MainActor
    static func firstFrame() {
        let milliseconds = sinceLaunch() * 1000
        log.info("first frame \(milliseconds, format: .fixed(precision: 0)) ms after launch")
        #if ORZEN_TEST_HOOKS
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "-OrZenLaunchProbe"), flag + 1 < arguments.count else { return }
        let url = URL(fileURLWithPath: arguments[flag + 1])
        // The CPU time used so far, all threads: the work launching took, which a busy machine
        // changes far less than the time on the clock.
        let cpu = Double(clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)) / 1_000_000
        let line = Data(String(format: "%.1f %.1f %.1f\n", milliseconds, cpu, mainThreadCPU()).utf8)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(line)
            try? handle.close()
        } else {
            try? line.write(to: url)
        }
        NSApp.terminate(nil)
        #endif
    }

    #if ORZEN_TEST_HOOKS
    /// The main thread's own CPU time so far: the work on the way to the first frame, without the
    /// waiting a busy machine adds to the time on the clock or the work done beside it.
    private static func mainThreadCPU() -> Double {
        var info = thread_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout<thread_basic_info>.size / MemoryLayout<integer_t>.size)
        let thread = mach_thread_self()
        defer { mach_port_deallocate(mach_task_self_, thread) }
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { thread_info(thread, thread_flavor_t(THREAD_BASIC_INFO), $0, &count) }
        }
        guard result == KERN_SUCCESS else { return 0 }
        let user = Double(info.user_time.seconds) * 1000 + Double(info.user_time.microseconds) / 1000
        let system = Double(info.system_time.seconds) * 1000 + Double(info.system_time.microseconds) / 1000
        return user + system
    }
    #endif
}
