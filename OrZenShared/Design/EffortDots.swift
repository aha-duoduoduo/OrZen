import CoreGraphics
import Foundation
import QuartzCore

/// The reasoning effort's bar, as the composer turns into it on the Mac and the phone: the level
/// in dots on the left, then a track filled in dots up to the level chosen, sparse at its start
/// and dense at its edge, with a tick for each level beyond it. Every level fills a share, the top
/// one to the bar's right end. The dots flow to the right and flicker, each level well faster
/// than the one below and with more dots flaring, drawing out into streaks as they speed up; a
/// new level eases the flow to its pace. After the bar of Claude's desktop app, in OrZen's own
/// dots. This holds the bar's state, its motion and its drawing; each platform's view takes the
/// pointer or the finger and runs the frames.
struct EffortDots {
    /// The levels, lowest first, as the agent names them.
    private(set) var levels: [String] = []
    /// The level taken, by index.
    private(set) var chosen = 0

    static let pitch: CGFloat = 3
    static let wordPitch: CGFloat = 1.8
    static let padding: CGFloat = 18
    /// Between the word and the track.
    static let gap: CGFloat = 14
    /// The top level's flow, in points a second; lower levels flow slower.
    static let topSpeed: CGFloat = 520

    /// Where the fill's edge is drawn, from 0 to 1, moving toward `target`.
    private var shown: CGFloat = 0
    var target: CGFloat = 0
    /// The widest level's word, so the track stays put as the word changes.
    private var wordWidth: CGFloat = 0
    /// The word before the level changed, fading out while the new one comes.
    private var leaving: (word: String, since: CFTimeInterval)?
    /// How far the dots have flowed, and how fast they flow now.
    private var flow: CGFloat = 0
    private var speed: CGFloat = 0

    /// Shows `levels` with `current` taken; the fill grows to it from nothing.
    mutating func open(levels: [String], current: String?) {
        self.levels = levels
        wordWidth = levels.map { DotMatrix.width(DotMatrix.effortWord($0), pitch: Self.wordPitch) }.max() ?? 0
        chosen = current.flatMap { levels.firstIndex(of: $0) } ?? max(0, levels.count / 2)
        shown = 0
        target = fraction(of: chosen)
        leaving = nil
        flow = 0
        speed = 0
    }

    var word: String { DotMatrix.effortWord(levels.isEmpty ? nil : levels[chosen]) }
    var level: String? { levels.isEmpty ? nil : levels[chosen] }
    var atTop: Bool { !levels.isEmpty && chosen == levels.count - 1 }

    /// Levels below the top, for what grows by a factor a level.
    private func below(_ index: Int) -> CGFloat { CGFloat(max(0, levels.count - 1 - index)) }

    /// A level's flow: each about two and a half times the one below, the top at full speed, so
    /// the lowest barely moves and the last steps leap.
    private func pace(of index: Int) -> CGFloat { Self.topSpeed / pow(2.6, below(index)) }

    /// The share of dots that flare: about a quarter at the top, fewer than half as many each level
    /// down, a scattered few at the lowest.
    private var flaring: CGFloat { 0.24 / pow(2.3, below(chosen)) }

    /// The share of dots dimmed, which gives the flicker its depth: most at the top.
    private var dimming: CGFloat { 0.4 / pow(1.8, below(chosen)) }

    /// How far toward the top the level is, for the thinning that keeps streaks apart.
    private var liveliness: CGFloat { levels.isEmpty ? 0 : fraction(of: chosen) }

    func fraction(of index: Int) -> CGFloat {
        levels.isEmpty ? 1 : CGFloat(index + 1) / CGFloat(levels.count)
    }

    /// The track runs from after the word to the bar's right end.
    private func span(_ width: CGFloat) -> (start: CGFloat, end: CGFloat) {
        let start = Self.padding + wordWidth + Self.gap
        return (start, max(start + 1, width))
    }

    private func edge(_ fraction: CGFloat, width: CGFloat) -> CGFloat {
        let span = span(width)
        return span.start + (span.end - span.start) * fraction
    }

    // MARK: Picking

    /// Takes the level at `index`; whether it changed.
    @discardableResult
    mutating func pick(_ index: Int) -> Bool {
        let index = max(0, min(levels.count - 1, index))
        guard !levels.isEmpty, index != chosen else { return false }
        leaving = (levels[chosen], CACurrentMediaTime())
        chosen = index
        return true
    }

    /// The level under a point across the bar.
    func index(at x: CGFloat, width: CGFloat) -> Int {
        let span = span(width)
        let fraction = max(0, min(1, (x - span.start) / (span.end - span.start)))
        return max(0, min(levels.count - 1, Int((fraction * CGFloat(levels.count)).rounded()) - 1))
    }

    /// The fill follows the finger or the pointer; the word, the level nearest it.
    mutating func follow(x: CGFloat, width: CGFloat) {
        pick(index(at: x, width: width))
        let span = span(width)
        target = max(0, min(1, (x - span.start) / (span.end - span.start)))
    }

    /// Let go: the fill settles on the level taken.
    mutating func settle() { target = fraction(of: chosen) }

    // MARK: Motion

    /// One frame: the edge eases toward where it should be, quickly and slower as it arrives; the
    /// flow eases to the level's pace over about a second.
    mutating func step(elapsed: CGFloat, now: CFTimeInterval) {
        shown += (target - shown) * min(1, elapsed * 14)
        if abs(target - shown) < 0.001 { shown = target }
        speed += (pace(of: chosen) - speed) * min(1, elapsed * 2.4)
        flow += speed * elapsed
        if let leaving, now - leaving.since > 0.18 { self.leaving = nil }
    }

    // MARK: Drawing

    /// Draws the bar into `context`, in a box whose origin is its top left.
    func draw(in context: CGContext, bounds: CGRect, fill: PlatformColor, ink: PlatformColor, tick: PlatformColor) {
        let radius = bounds.height / 2
        let capsule = CGPath(roundedRect: bounds, cornerWidth: radius, cornerHeight: radius, transform: nil)
        context.saveGState()
        context.setFillColor(fill.cgColor)
        context.addPath(capsule)
        context.fillPath()
        context.addPath(capsule)
        context.clip()
        drawFill(in: context, bounds: bounds, ink: ink)
        context.restoreGState()
        drawTicks(in: context, bounds: bounds, color: tick)
        drawWord(bounds: bounds, ink: ink)
    }

    /// Dots on a grid from the track's start to the edge, more of them and larger toward it, as a
    /// halftone fades in. Each row flows right at its own pace, wrapping round, its dots drawn out
    /// into streaks by the speed, and each dot flickers between dim, lit and bright.
    private func drawFill(in context: CGContext, bounds: CGRect, ink: PlatformColor) {
        let start = span(bounds.width).start
        let edge = edge(shown, width: bounds.width)
        guard edge > start else { return }
        let length = edge - start
        let pitch = Self.pitch
        // The flicker changes some twenty times a second; livelier the higher the level.
        let frame = Int(CACurrentMediaTime() * 24)
        let lively = liveliness
        let flares = flaring, dims = dimming
        let dim = CGMutablePath(), dots = CGMutablePath(), bright = CGMutablePath()
        var row = 0
        var y = pitch / 2
        while y < bounds.height {
            let rowPace = 0.7 + 0.6 * Self.noise(row, 7919)
            let travel = flow * rowPace
            let streak = min(6, speed * rowPace * 0.011)
            var column = 0
            var base = pitch / 2 + (row % 2 == 0 ? 0 : pitch / 2)
            while base < length {
                let along = (base + travel).truncatingRemainder(dividingBy: length)
                let toward = max(0, min(1, along / length))
                // Dense at the edge; a fixed scatter per dot keeps them where they were. A few
                // dots fewer the faster they go, so the streaks stay apart.
                if Self.noise(column, row) < pow(toward, 1.7) * (1 - 0.2 * lively) {
                    let size = pitch * (0.35 + 0.4 * toward)
                    let x = bounds.minX + start + along
                    let dot = CGRect(x: x - size / 2 - streak, y: bounds.minY + y - size / 2, width: size + streak, height: size)
                    let flicker = Self.noise(column &* 31 &+ frame, row &* 17 &+ frame &* 7)
                    let path = flicker < flares ? bright : flicker > 1 - dims ? dim : dots
                    if streak > 0.5 {
                        path.addPath(CGPath(roundedRect: dot, cornerWidth: size / 2, cornerHeight: size / 2, transform: nil))
                    } else {
                        path.addEllipse(in: dot)
                    }
                }
                base += pitch
                column += 1
            }
            y += pitch
            row += 1
        }
        for (path, alpha) in [(dim, 0.2), (dots, 0.45), (bright, 1.0)] as [(CGMutablePath, CGFloat)] {
            context.setFillColor(ink.withAlphaComponent(alpha).cgColor)
            context.addPath(path)
            context.fillPath()
        }
    }

    /// A small dot for each level not yet reached.
    private func drawTicks(in context: CGContext, bounds: CGRect, color: PlatformColor) {
        guard !levels.isEmpty else { return }
        context.setFillColor(color.cgColor)
        for index in levels.indices {
            let x = edge(fraction(of: index), width: bounds.width)
            guard x > edge(shown, width: bounds.width) + 4, x < bounds.width - bounds.height / 2 else { continue }
            context.fillEllipse(in: CGRect(x: bounds.minX + x - 1.5, y: bounds.midY - 1.5, width: 3, height: 3))
        }
    }

    private func drawWord(bounds: CGRect, ink: PlatformColor) {
        guard !levels.isEmpty else { return }
        let height = DotMatrix.height(pitch: Self.wordPitch)
        let x = bounds.minX + Self.padding
        let y = bounds.minY + round((bounds.height - height) / 2)
        let progress = leaving.map { min(1, CGFloat((CACurrentMediaTime() - $0.since) / 0.18)) } ?? 1
        // Folding into the composer's word, the bar's own fades as the bar narrows, so the two are
        // never seen side by side.
        let room = min(1, max(0, (bounds.width - 140) / 120))
        if let leaving, progress < 1 {
            DotMatrix.draw(DotMatrix.effortWord(leaving.word), at: CGPoint(x: x, y: y - 4 * progress),
                           pitch: Self.wordPitch, color: ink.withAlphaComponent((1 - progress) * room))
        }
        DotMatrix.draw(DotMatrix.effortWord(levels[chosen]), at: CGPoint(x: x, y: y + 4 * (1 - progress)),
                       pitch: Self.wordPitch, color: ink.withAlphaComponent(progress * room))
    }

    /// The same scatter on every frame: a dot's place decides it.
    private static func noise(_ column: Int, _ row: Int) -> CGFloat {
        var value = UInt32(truncatingIfNeeded: column &* 73_856_093 ^ row &* 19_349_663)
        value ^= value >> 13
        value = value &* 1_274_126_177
        value ^= value >> 16
        return CGFloat(value % 1000) / 1000
    }
}
