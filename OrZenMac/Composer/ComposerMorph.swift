import AppKit

@MainActor
final class ComposerMorph: NSObject {
    static let duration: CFTimeInterval = 0.26

    private struct Piece {
        let view: NSView
        var from: CGRect
        var to: CGRect
        var fromAlpha: CGFloat
        var toAlpha: CGFloat
        let keepsSize: Bool
        let fadesLate: Bool
    }

    private var pieces: [ObjectIdentifier: Piece] = [:]
    private var link: CADisplayLink?
    private var started: CFTimeInterval = 0
    private var length = ComposerMorph.duration
    var slowNext: CFTimeInterval?
    private weak var owner: NSView?

    init(owner: NSView) {
        self.owner = owner
    }

    var isMoving: Bool { link != nil }

    /// Where `view` goes. Without `animated` it is there at once, ending any move it was in, unless
    /// it is already moving there: a layout in the middle of a move lets it finish.
    func place(_ view: NSView, frame: CGRect, alpha: CGFloat = 1, keepsSize: Bool = false, fadesLate: Bool = false, animated: Bool) {
        let id = ObjectIdentifier(view)
        if let moving = pieces[id], moving.to == frame, moving.toAlpha == alpha { return }
        guard animated, owner?.window != nil else {
            pieces[id] = nil
            if view.frame != frame { view.frame = frame }
            if view.alphaValue != alpha { view.alphaValue = alpha }
            return
        }
        if pieces[id] == nil, view.frame == frame, view.alphaValue == alpha { return }
        pieces[id] = Piece(view: view, from: view.frame, to: frame, fromAlpha: view.alphaValue, toAlpha: alpha, keepsSize: keepsSize, fadesLate: fadesLate)
        if keepsSize { view.setFrameSize(frame.size) }
        start()
    }

    private func start() {
        started = CACurrentMediaTime()
        if let slow = slowNext {
            length = slow
            slowNext = nil
        } else if link == nil {
            length = Self.duration
        }
        for (id, piece) in pieces {
            var piece = piece
            piece.from = CGRect(origin: piece.view.frame.origin, size: piece.keepsSize ? piece.to.size : piece.view.frame.size)
            piece.fromAlpha = piece.view.alphaValue
            pieces[id] = piece
        }
        guard link == nil, let owner else { return }
        let link = owner.displayLink(target: self, selector: #selector(step(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func step(_ link: CADisplayLink) {
        let linear = min(1, (CACurrentMediaTime() - started) / length)
        let progress = CGFloat(1 - pow(1 - linear, 3))
        for piece in pieces.values {
            let frame = CGRect(
                x: lerp(piece.from.minX, piece.to.minX, progress), y: lerp(piece.from.minY, piece.to.minY, progress),
                width: piece.keepsSize ? piece.to.width : lerp(piece.from.width, piece.to.width, progress),
                height: piece.keepsSize ? piece.to.height : lerp(piece.from.height, piece.to.height, progress))
            piece.view.frame = frame
            let fade = piece.fadesLate ? max(0, (progress - 0.6) / 0.4) : piece.toAlpha < piece.fromAlpha ? min(1, progress * 1.6) : progress
            piece.view.alphaValue = lerp(piece.fromAlpha, piece.toAlpha, fade)
        }
        guard linear >= 1 else { return }
        for piece in pieces.values {
            piece.view.frame = piece.to
            piece.view.alphaValue = piece.toAlpha
        }
        pieces = [:]
        link.invalidate()
        self.link = nil
    }

    private func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }
}
