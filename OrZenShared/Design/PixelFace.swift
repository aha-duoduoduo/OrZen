import CoreGraphics
import Foundation
import QuartzCore

/// A subagent's face, after DiceBear's Pixelbot (CC0 1.0, dicebear.com): eyes and a mouth lit on a
/// grid of rounded cells, the middle ten by ten of its twelve, drawn straight on the surface in the
/// one ink of the app's dot matrices: the grid faint, the face as bright as the text. Seven eyes and
/// five mouths make 35 faces; a conversation's subagents each get one of their own while there are
/// faces to go round. A working one glances aside and back and blinks now and then; one done smiles
/// wider and steps back; one failed steps back.
struct PixelFace: Hashable, Sendable {
    enum Mood: Hashable, Sendable { case working, waiting, done, failed }

    let eyes: Int
    let mouth: Int

    init(_ index: Int) {
        eyes = (index / Self.mouths.count) % Self.eyes.count
        mouth = index % Self.mouths.count
    }

    static let count = eyes.count * mouths.count

    /// Faces for a conversation's subagents, given in the order they started: each the one its id
    /// picks, or the next one not taken yet.
    static func assign(_ ids: [String]) -> [String: PixelFace] {
        var taken = Set<Int>()
        var faces: [String: PixelFace] = [:]
        for id in ids {
            var pick = Int(hash(id) % UInt64(count))
            if taken.count < count { while taken.contains(pick) { pick = (pick + 1) % count } }
            taken.insert(pick)
            faces[id] = PixelFace(pick)
        }
        return faces
    }

    /// Where in its beat a face starts, so faces side by side do not glance and blink together.
    static func seed(_ id: String) -> Double { Double((hash(id) >> 20) % 1000) / 100 }

    /// FNV-1a: Swift's own hash changes from one launch to the next.
    private static func hash(_ id: String) -> UInt64 {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in id.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
        return hash
    }

    // MARK: Moving

    /// The cells lit at `time`, as row * 12 + column of the full grid: a working face's eyes moved
    /// by its glance and closed, row by row from the top, by its blink.
    func lit(_ mood: Mood, at time: Double, seed: Double) -> Set<Int> {
        var shift = 0, closed = 0
        if mood == .working {
            let glance = (time + seed * 0.37).truncatingRemainder(dividingBy: 3.2) / 3.2
            shift = glance < 0.14 ? 0 : glance < 0.36 ? -1 : glance < 0.5 ? 0 : glance < 0.72 ? 1 : 0
            let blink = (time + seed * 0.91).truncatingRemainder(dividingBy: 4.1)
            closed = blink < 0.07 ? 1 : blink < 0.14 ? 2 : blink < 0.22 ? 3 : blink < 0.29 ? 2 : blink < 0.36 ? 1 : 0
        }
        var cells = Set<Int>()
        for cell in Self.eyes[eyes] where cell.layer >= closed { cells.insert(cell.row * 12 + cell.column + shift) }
        // Done, the mouth's wider smile.
        for cell in Self.mouths[mouth] where cell.layer == 0 || mood == .done { cells.insert(cell.row * 12 + cell.column) }
        return cells
    }

    // MARK: Drawing

    /// Draws the face filling `rect`, its cells in `ink` at the brightness its mood gives them.
    func draw(in context: CGContext, rect: CGRect, mood: Mood, lit: Set<Int>, ink: CGColor) {
        let unit = rect.width / Self.span
        let grid = CGMutablePath(), face = CGMutablePath()
        for row in 1...10 {
            for column in 1...10 {
                let cell = CGRect(x: rect.minX + (CGFloat(column) + 0.07 - Self.origin) * unit, y: rect.minY + (CGFloat(row) + 0.07 - Self.origin) * unit,
                                  width: 0.86 * unit, height: 0.86 * unit)
                let path = lit.contains(row * 12 + column) ? face : grid
                path.addRoundedRect(in: cell, cornerWidth: 0.24 * unit, cornerHeight: 0.24 * unit)
            }
        }
        let quiet = mood == .done || mood == .failed
        let base = ink.alpha
        context.saveGState()
        for (path, share) in [(grid, quiet ? 0.042 : 0.06), (face, quiet ? 0.5 : 1)] as [(CGMutablePath, CGFloat)] {
            context.setFillColor(ink.copy(alpha: base * share) ?? ink)
            context.addPath(path)
            context.fillPath()
        }
        context.restoreGState()
    }

    /// The grid drawn spans from the first shown cell's edge to the last's, a little past them.
    private static let origin: CGFloat = 0.62
    private static let span: CGFloat = 10.76

    // MARK: Faces

    /// A cell: its row and column on the grid, and its layer. For eyes the layer is the row a blink
    /// closes it on (0 first, from the top); for a mouth, 0 is the smile and 1 the wider one's.
    private struct Cell {
        let row: Int, column: Int, layer: Int
        init(_ row: Int, _ column: Int, _ layer: Int) { (self.row, self.column, self.layer) = (row, column, layer) }
    }

    /// Round, happy, blocks, soft, tall, slim and wide.
    private static let eyes: [[Cell]] = [
        [.init(3, 3, 0), .init(3, 8, 0), .init(4, 2, 1), .init(4, 3, 1), .init(4, 4, 1), .init(4, 9, 1), .init(4, 8, 1), .init(4, 7, 1), .init(5, 3, 2), .init(5, 8, 2)],
        [.init(4, 3, 1), .init(4, 8, 1), .init(5, 2, 2), .init(5, 4, 2), .init(5, 9, 2), .init(5, 7, 2)],
        [.init(4, 2, 1), .init(4, 3, 1), .init(4, 9, 1), .init(4, 8, 1), .init(5, 2, 2), .init(5, 3, 2), .init(5, 9, 2), .init(5, 8, 2)],
        [.init(5, 2, 2), .init(5, 3, 2), .init(5, 4, 2), .init(5, 9, 2), .init(5, 8, 2), .init(5, 7, 2)],
        [.init(3, 3, 0), .init(3, 2, 0), .init(3, 8, 0), .init(3, 9, 0), .init(4, 2, 1), .init(4, 3, 1), .init(4, 9, 1), .init(4, 8, 1),
         .init(5, 3, 2), .init(5, 2, 2), .init(5, 8, 2), .init(5, 9, 2)],
        [.init(4, 3, 1), .init(4, 8, 1), .init(5, 3, 2), .init(5, 8, 2)],
        [.init(4, 2, 1), .init(4, 3, 1), .init(4, 4, 1), .init(4, 9, 1), .init(4, 8, 1), .init(4, 7, 1), .init(5, 2, 2), .init(5, 3, 2), .init(5, 4, 2),
         .init(5, 9, 2), .init(5, 8, 2), .init(5, 7, 2)]
    ]

    /// Smile, big smile, flat, tiny and open.
    private static let mouths: [[Cell]] = [
        [.init(8, 4, 0), .init(9, 5, 0), .init(9, 6, 0), .init(8, 7, 0), .init(8, 3, 1), .init(9, 4, 1), .init(9, 5, 1), .init(9, 6, 1), .init(9, 7, 1), .init(8, 8, 1)],
        [.init(8, 3, 0), .init(9, 4, 0), .init(9, 5, 0), .init(9, 6, 0), .init(9, 7, 0), .init(8, 8, 0), .init(8, 2, 1), .init(9, 3, 1), .init(9, 4, 1),
         .init(9, 5, 1), .init(9, 6, 1), .init(9, 7, 1), .init(9, 8, 1), .init(8, 9, 1)],
        [.init(9, 4, 0), .init(9, 5, 0), .init(9, 6, 0), .init(9, 7, 0), .init(9, 3, 1), .init(9, 4, 1), .init(9, 5, 1), .init(9, 6, 1), .init(9, 7, 1), .init(9, 8, 1)],
        [.init(9, 5, 0), .init(9, 6, 0), .init(9, 4, 1), .init(9, 5, 1), .init(9, 6, 1), .init(9, 7, 1)],
        [.init(8, 5, 0), .init(8, 6, 0), .init(9, 5, 0), .init(9, 6, 0), .init(8, 4, 1), .init(8, 5, 1), .init(8, 6, 1), .init(8, 7, 1),
         .init(9, 4, 1), .init(9, 5, 1), .init(9, 6, 1), .init(9, 7, 1)]
    ]
}

extension PixelFace.Mood {
    /// A subagent's mood from the state its list shows.
    init(_ glyph: Glyph) {
        switch glyph {
        case .running, .awaiting, .working: self = .working
        case .needs: self = .waiting
        case .failed, .failedUnread: self = .failed
        default: self = .done
        }
    }
}

/// What a face view does on each beat of the clock.
@MainActor
protocol PixelFaceTicking: AnyObject {
    func tick(_ time: Double)
}

/// One clock for every working face on screen, at fifteen beats a second (a blink's steps are
/// 70 ms), running only while one is there; each face redraws only when what it shows changes.
@MainActor
enum PixelFaceClock {
    private final class Weak {
        weak var face: PixelFaceTicking?
        init(_ face: PixelFaceTicking) { self.face = face }
    }
    private static var faces: [Weak] = []
    private static var timer: Timer?

    static var now: Double { CACurrentMediaTime() }

    static func add(_ face: PixelFaceTicking) {
        faces.removeAll { $0.face == nil || $0.face === face }
        faces.append(Weak(face))
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 1.0 / 15, repeats: true) { _ in
            MainActor.assumeIsolated { beat() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    static func remove(_ face: PixelFaceTicking) {
        faces.removeAll { $0.face == nil || $0.face === face }
        if faces.isEmpty { stop() }
    }

    private static func beat() {
        faces.removeAll { $0.face == nil }
        guard !faces.isEmpty else { return stop() }
        let time = now
        for entry in faces { entry.face?.tick(time) }
    }

    private static func stop() {
        timer?.invalidate()
        timer = nil
    }
}
