import SwiftUI

/// The first start's opening, 一隙光: in the dark only the mark's gap lets light through, running
/// up it until all of it shines; then the halves take the light and the gap goes dark, as the mark
/// is. While the app still waits (the Mac's own Host being installed), a little light breathes in
/// the gap. The same on the Mac and the phone, only its size differs.
struct GapLight: View {
    /// Waiting after the opening: the gap breathes until this turns false.
    var waiting: Bool
    @State private var start = Date()
    @State private var still = false

    /// The opening's length: from here the mark is still.
    static let length: TimeInterval = 3.0

    var body: some View {
        TimelineView(.animation(paused: still)) { timeline in
            let t = timeline.date.timeIntervalSince(start)
            Canvas { context, size in
                Self.draw(at: t, waiting: waiting, in: CGRect(origin: .zero, size: size), context: &context)
            }
        }
        .accessibilityLabel("OrZen")
        // Once the opening has played and nothing is waited on, the timeline stops.
        // From when it shows, not when it was made: a window is built before it is on screen.
        .onAppear { start = Date() }
        .task(id: waiting) {
            still = false
            guard !waiting else { return }
            try? await Task.sleep(for: .seconds(max(0, Self.length + 0.3 - Date().timeIntervalSince(start))))
            if !Task.isCancelled { still = true }
        }
    }

    /// The moment `t` seconds in, in `rect`.
    static func draw(at t: TimeInterval, waiting: Bool, in rect: CGRect, context: inout GraphicsContext) {
        let unit = min(rect.width, rect.height) / 184
        let run = inOut(segment(t, 0.3, 1.7))
        let fill = sine(segment(t, 1.5, 2.1))
        let turn = inOut(segment(t, 2.0, 3.0))
        let halves = OrZenMark.halves(in: rect).reduce(into: Path()) { $0.addPath(Path($1)) }
        let gap = Path(OrZenMark.gap(in: rect))
        let opening = Path(OrZenMark.gapShape(in: rect))

        // The light, seen only through the gap: clipped to the gap's own outline, so its ends are
        // the mark's edge from the first frame to the last. The bloom blurs this clipped light as a
        // whole, so it fades round the ends instead of being cut off across them.
        func light(_ context: inout GraphicsContext, strength: Double, through: CGFloat) {
            context.drawLayer { layer in
                layer.clip(to: opening)
                let lit = gap.trimmedPath(from: 0, to: through)
                layer.stroke(lit, with: .color(.white.opacity(strength)), lineWidth: 30 * unit)
                if through > 0, through < 1, let bead = lit.currentPoint {
                    let radius = 22 * unit
                    layer.fill(Path(ellipseIn: CGRect(x: bead.x - radius, y: bead.y - radius, width: radius * 2, height: radius * 2)),
                               with: .radialGradient(Gradient(stops: [.init(color: .white, location: 0), .init(color: .white.opacity(0.75), location: 0.4),
                                                                      .init(color: .white.opacity(0), location: 1)]),
                                                     center: bead, startRadius: 0, endRadius: radius))
                }
            }
        }
        if turn < 1 {
            for bloom in [false, true] {
                context.drawLayer { layer in
                    layer.opacity = (1 - turn) * (bloom ? 0.55 : 1)
                    if bloom { layer.addFilter(.blur(radius: 7 * unit)) }
                    light(&layer, strength: 0.18 + 0.7 * fill, through: run)
                }
            }
        }
        if waiting, t > length + 0.2 {
            let breath = sin((t - length - 0.2) * 1.4)
            light(&context, strength: 0.1 * breath * breath, through: 1)
        }
        context.fill(halves, with: .color(Color(Theme.t1).opacity(turn)))
    }
}

/// The phone's viewfinder and the mark as one: at 0 a thin outline of the mark's rounded square,
/// filling and then opening its gap until at 1 it is the mark. The first start turns the mark into
/// the viewfinder after the opening, and back when the phone has paired.
struct MarkFinder: View, Animatable {
    var mark: CGFloat
    /// The outline's brightness, as the camera shows behind it.
    var outline: Color = .white.opacity(0.7)

    nonisolated var animatableData: CGFloat {
        get { mark }
        set { mark = newValue }
    }

    var body: some View {
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size)
            let unit = min(size.width, size.height) / 184
            let filled = sine(min(1, mark / 0.5))
            let open = inOut(min(1, max(0, (mark - 0.45) / 0.55)))
            let square = Path(roundedRect: rect.insetBy(dx: 6.75 * unit, dy: 6.75 * unit), cornerRadius: 172 * 0.27 * unit, style: .continuous)
            context.drawLayer { layer in
                layer.fill(square, with: .color(Color(Theme.t1).opacity(filled)))
                layer.stroke(square, with: .color(outline.opacity(1 - filled)), lineWidth: 1.5)
                if open > 0 {
                    layer.blendMode = .destinationOut
                    layer.stroke(Path(OrZenMark.gap(in: rect)), with: .color(.black), lineWidth: 15 * unit * open)
                }
            }
        }
    }
}

/// A light running round the viewfinder while the phone pairs with what it scanned.
struct FinderRunning: View {
    var body: some View {
        TimelineView(.animation) { timeline in
            let phase = CGFloat(timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6)
            Canvas { context, size in
                let unit = min(size.width, size.height) / 184
                let square = Path(roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 6.75 * unit, dy: 6.75 * unit),
                                  cornerRadius: 172 * 0.27 * unit, style: .continuous)
                context.stroke(square, with: .color(.white.opacity(0.22)), lineWidth: 2)
                let from = phase, to = phase + 0.22
                let pieces: [(CGFloat, CGFloat)] = to > 1 ? [(from, 1), (0, to - 1)] : [(from, to)]
                for piece in pieces {
                    context.stroke(square.trimmedPath(from: piece.0, to: piece.1), with: .color(.white.opacity(0.95)),
                                   style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                }
            }
        }
    }
}

private func segment(_ t: Double, _ a: Double, _ b: Double) -> CGFloat { CGFloat(min(1, max(0, (t - a) / (b - a)))) }
private func inOut(_ x: CGFloat) -> CGFloat { x < 0.5 ? 4 * x * x * x : 1 - pow(-2 * x + 2, 3) / 2 }
private func sine(_ x: CGFloat) -> CGFloat { -(cos(.pi * x) - 1) / 2 }
