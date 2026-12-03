import Foundation
import Observation
import os

/// The text's size on the Mac, 80% to 160% of the design's: saved in defaults, chosen in
/// Settings › 通用 › 显示 or by ⌘+ / ⌘- / ⌘0. Elsewhere it is always 100%.
///
/// A new size shows in one frame. The open conversation's transcript, the `leader`, is laid out
/// at it off the main thread first; only then does the app draw at it (`shown`), the sidebar, the
/// composer and the transcript in the same turn. With no transcript to wait for it shows at once.
@MainActor @Observable
final class FontScale {
    static let shared = FontScale()
    /// Posted once the app draws at a new size.
    nonisolated static let didChangeNotification = Notification.Name("OrZenFontScaleDidChange")
    nonisolated static let range: ClosedRange<Double> = 0.8...1.6
    nonisolated static let keyStep: Double = 0.1
    nonisolated static let sliderStep: Double = 0.05
    nonisolated private static let key = "orzen.fontScale"

    /// The size drawn, for any thread.
    nonisolated private static let drawn = DrawnScale(CGFloat(savedValue()))

    /// The size the app draws at: in a layout built ahead of a change (`LayoutScale`), the size
    /// it is built for.
    nonisolated static var current: CGFloat {
        #if os(macOS)
        LayoutScale.building ?? drawn.value
        #else
        1
        #endif
    }

    nonisolated private static func savedValue() -> Double {
        let raw = UserDefaults.standard.double(forKey: key)
        return raw > 0 ? clamp(raw) : 1
    }

    nonisolated private static func clamp(_ value: Double) -> Double {
        let clamped = min(max(value, range.lowerBound), range.upperBound)
        return (clamped / sliderStep).rounded() * sliderStep
    }

    /// The size chosen, by the slider or the menu.
    var scale: Double {
        didSet {
            let normalized = Self.clamp(scale)
            if normalized != scale {
                scale = normalized
                return
            }
            guard abs(normalized - oldValue) > 0.0001 else { return }
            UserDefaults.standard.set(normalized, forKey: Self.key)
            chosen()
        }
    }
    /// The size drawn.
    private var shown: Double { Double(Self.drawn.value) }

    /// The open conversation's transcript: given a new size, it starts laying itself out at it
    /// and calls `show` when the layout is ready, or says there is nothing to wait for.
    var leader: ((CGFloat) -> Bool)?
    /// A layout that never comes does not hold the change back for long.
    private var fallback: Task<Void, Never>?

    private init() {
        scale = Self.savedValue()
    }

    var canZoomIn: Bool { scale < Self.range.upperBound - 0.001 }
    var canZoomOut: Bool { scale > Self.range.lowerBound + 0.001 }
    var isDefault: Bool { abs(scale - 1) < 0.001 }
    var percentText: String { "\(Int((scale * 100).rounded()))%" }

    func zoomIn() { scale = Self.clamp((floor(scale / Self.keyStep + 0.001) + 1) * Self.keyStep) }
    func zoomOut() { scale = Self.clamp((ceil(scale / Self.keyStep - 0.001) - 1) * Self.keyStep) }
    func reset() { scale = 1 }

    private func chosen() {
        fallback?.cancel()
        guard let leader, leader(CGFloat(scale)) else { return show(CGFloat(scale)) }
        fallback = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self else { return }
            self.show(CGFloat(self.scale))
        }
    }

    /// The app draws at `value` from now: the leader calls it in the turn it shows its layout.
    func show(_ value: CGFloat) {
        fallback?.cancel()
        fallback = nil
        guard abs(Double(value) - shown) > 0.0001 else { return }
        Self.drawn.set(value)
        NotificationCenter.default.post(name: Self.didChangeNotification, object: self)
    }
}

/// The size drawn. Reading it counts as observing it, so a SwiftUI body that takes any scaled size of
/// `Theme` is drawn again when it changes, also one whose own inputs stay the same.
nonisolated private final class DrawnScale: Observable, Sendable {
    private let registrar = ObservationRegistrar()
    private let stored: OSAllocatedUnfairLock<CGFloat>

    init(_ value: CGFloat) { stored = OSAllocatedUnfairLock(initialState: value) }

    var value: CGFloat {
        registrar.access(self, keyPath: \.value)
        return stored.withLock { $0 }
    }

    func set(_ value: CGFloat) {
        registrar.withMutation(of: self, keyPath: \.value) { stored.withLock { $0 = value } }
    }
}

/// The text size a layout off the main thread is built for, ahead of the one drawn.
enum LayoutScale {
    @TaskLocal static var building: CGFloat?
}
