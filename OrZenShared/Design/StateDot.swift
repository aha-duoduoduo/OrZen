import QuartzCore

enum StateDot: Hashable, Sendable {
    case needs, failedUnread, running, awaiting, unread, failed, done, inactive

    #if os(macOS)
    static let diameter: CGFloat = 8
    #else
    static let diameter: CGFloat = 12
    #endif
    /// A project's or a day's row lists its conversations' dots smaller, so that a row of them
    /// leaves the name its room (at 12, six took 87 of a 193-point sidebar): on the Mac as they
    /// were before the dots (made 6 for a while on 2026-11-12, the user asked for them back), on
    /// the phone as they were too.
    #if os(macOS)
    static let groupDiameter: CGFloat = 4
    #else
    static let groupDiameter: CGFloat = 6
    #endif
    static let sweep: CFTimeInterval = 6

    init?(_ glyph: Glyph?) {
        switch glyph {
        case .needs, .paused: self = .needs
        case .failedUnread: self = .failedUnread
        case .running: self = .running
        case .awaiting: self = .awaiting
        case .unread: self = .unread
        case .failed: self = .failed
        case .done: self = .done
        case .inactive: self = .inactive
        default: return nil
        }
    }

    @MainActor var color: PlatformColor {
        switch self {
        case .needs: Theme.warm
        case .failedUnread, .failed: Theme.fail
        case .running, .awaiting, .unread: Theme.t1
        case .done: Theme.dotDone
        case .inactive: Theme.dotQuiet
        }
    }

    var strength: CGFloat { self == .failed ? 0.6 : 1 }

    var arrives: Bool { self == .needs || self == .unread || self == .failedUnread }
}

final class StateDotLayer: CAShapeLayer {
    private(set) var dot: StateDot?
    private(set) var plain = false
    var rests = false

    override init() {
        super.init()
        fillRule = .evenOdd
    }
    override init(layer: Any) { super.init(layer: layer) }
    required init?(coder: NSCoder) { fatalError() }

    @MainActor func show(_ next: StateDot, color base: CGColor, plain: Bool = false) {
        let shapeChanges = next != dot || plain != self.plain || path == nil
        dot = next
        self.plain = plain
        let color = base.copy(alpha: base.alpha * next.strength) ?? base
        fillColor = color
        if shapeChanges { path = Self.path(next, in: bounds, plain: plain) }
        animate()
    }

    /// The motions for the state shown, again: a layer leaving the screen can lose them.
    @MainActor func animate() {
        if dot == .running, !rests { Breath.start(self) } else { Breath.stop(self) }
        if dot == .awaiting, !plain, !rests, !Breath.still {
            guard animation(forKey: "sweep") == nil else { return }
            let now = CACurrentMediaTime()
            addTurn(period: StateDot.sweep, forKey: "sweep", beginTime: now - now.truncatingRemainder(dividingBy: StateDot.sweep))
        } else {
            removeAnimation(forKey: "sweep")
        }
    }

    override var bounds: CGRect {
        didSet {
            guard bounds != oldValue else { return }
            if let dot { path = Self.path(dot, in: bounds, plain: plain) }
        }
    }

    private static func path(_ dot: StateDot, in box: CGRect, plain: Bool) -> CGPath {
        let path = CGMutablePath()
        path.addEllipse(in: box)
        guard !plain else { return path }
        let d = min(box.width, box.height)
        let middle = CGPoint(x: box.midX, y: box.midY)
        switch dot {
        case .unread, .failedUnread:
            let hole = d * 0.36
            path.addEllipse(in: CGRect(x: middle.x - hole / 2, y: middle.y - hole / 2, width: hole, height: hole))
        case .awaiting:
            let width = d * 0.14, length = d * 0.38, behind = d * 0.07
            path.addPath(CGPath(roundedRect: CGRect(x: middle.x - width / 2, y: middle.y - (length - behind), width: width, height: length),
                                cornerWidth: width / 2, cornerHeight: width / 2, transform: nil))
        default:
            break
        }
        return path
    }
}
