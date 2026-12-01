import Foundation
import Observation

/// Runs `body` now, and again after any observable value it read changes: once per pass of the
/// main loop however many values changed. AppKit views follow the models with it. A body that also
/// reads a value of its own that is not observable, which decides what else it reads (the phone
/// list's search text), is run again by `again()` when that changes: called directly, it would
/// leave followed what the run before read.
@MainActor
final class Observing {
    private let body: @MainActor () -> Void
    private var cancelled = false
    /// The run whose reads are followed; a change to what an earlier one read is let go.
    private var generation = 0

    init(_ body: @escaping @MainActor () -> Void) {
        self.body = body
        run()
    }

    func cancel() { cancelled = true }

    /// Runs the body now, following what it reads this time.
    func again() {
        generation += 1
        run()
    }

    private func run() {
        guard !cancelled else { return }
        let current = generation
        withObservationTracking(body) { [weak self] in
            Task { @MainActor in
                guard let self, self.generation == current else { return }
                self.run()
            }
        }
    }
}
