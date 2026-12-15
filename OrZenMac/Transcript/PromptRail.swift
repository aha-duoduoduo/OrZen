import AppKit
import OrZenKit

/// Your messages as marks down the transcript's left margin, for finding your way in a long
/// conversation (as Codex has them). Left alone they are faint dots, but for the one being read: a
/// brighter, longer line. The pointer over their column grows them all into lines, swelling around
/// it, longest where it is and less with distance, the one pointed at lit; beside it, your message
/// and the start of the answer; a click goes to it. It lives in the scroll view, over the text, so
/// it stays put while the text moves; only its marks take the pointer.
///
/// Where they stand, the way they grow, the dots' size and their gray are the user's own tuning:
/// they stand beside the text, growing away from it, 3 points and brighter. Only the column's place moved by a point, so the
/// dots stand on the middle of the sidebar's switch above them.
final class PromptRail: NSView {
    struct Mark: Equatable {
        var id: String
        var text: String
        /// The start of the answer to it, for the preview; empty until one comes.
        var answer: String
    }

    var onPick: ((String) -> Void)?
    private(set) var marks: [Mark] = []
    /// Where each mark's message is among the transcript's rows, in order: the row, and how far down
    /// it, for one in a stretch that is not here.
    var places: [(row: Int, share: CGFloat)] = []
    /// While finding: its marks would read as where the matches are.
    var suppressed = false
    /// Where the marks center, in its own coordinates: the middle of the whole transcript, so they
    /// stay put while the composer under them grows or shrinks.
    var middle: CGFloat? { didSet { if middle != oldValue { needsLayout = true } } }
    /// Index into `marks` of the message being read.
    private var current: Int?
    /// The mark last picked, lit until the text is moved by hand: going to one of the last
    /// messages, which cannot rise to the reading line, would light another.
    var picked: Int?
    private var pointed: Int?
    private var motion = PromptRailMotion()
    private var link: CADisplayLink?
    private var lastFrame: CFTimeInterval = 0
    private var layers: [CALayer] = []
    /// What each layer was last given: only the marks that change are set again, a few dozen
    /// around the pointer rather than all of a long conversation's at each of its moves.
    private var placed: [CGRect] = []
    private var tints: [CGColor?] = []
    private let preview = PreviewBubble()
    private var tracking: NSTrackingArea?

    /// The marks' column at the left edge, where they take the pointer.
    static let column: CGFloat = 36
    /// The widest the preview beside the marks gets.
    static let previewWidth: CGFloat = 320
    /// With the rail's own 14 from the conversation's edge, a dot's middle is 20 points in, as
    /// the middle of the sidebar's switch is.
    private static let inset: CGFloat = 5
    /// A mark left alone: a dot as wide as the lines are thick.
    private static let dot: CGFloat = 2
    private static let width: CGFloat = 8
    private static let readWidth: CGFloat = 12
    private static let thickness: CGFloat = 2
    /// How much longer the mark under the pointer grows; those near it less, by distance.
    private static let swell: CGFloat = 16
    /// How far either side of the pointer the swell reaches, however close the marks sit: many
    /// make one smooth wave, few still swell around the pointer.
    private static let reach: CGFloat = 60
    /// How far either side of the middle the swell's top is round.
    private static let round: CGFloat = 10
    private static let slot: CGFloat = 10

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        preview.isHidden = true
        addSubview(preview)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// `current` is taken only when the messages change: rows rebuilt as an answer streams leave
    /// the same messages, and lighting the current one again each time it was cleared kept it from
    /// ever settling. An answer that grew only renews the preview.
    func show(_ marks: [Mark], current: Int?) {
        guard marks != self.marks else { return }
        let sameMessages = marks.map(\.id) == self.marks.map(\.id)
        self.marks = marks
        if sameMessages {
            if let pointed, !preview.isHidden { showPreview(pointed) }
            return
        }
        while layers.count < marks.count {
            let layer = CALayer()
            layer.cornerRadius = 1
            self.layer?.addSublayer(layer)
            layers.append(layer)
            placed.append(.null)
            tints.append(nil)
        }
        for (index, layer) in layers.enumerated() { layer.isHidden = index >= marks.count }
        pointed = nil
        picked = nil
        preview.isHidden = true
        self.current = current
        motion.read(current)
        motion.settle()
        place()
    }

    func light(_ current: Int?) {
        guard current != self.current else { return }
        self.current = current
        motion.read(current)
        move()
    }

    override func layout() {
        super.layout()
        place()
        updateTracking()
    }

    /// The marks' colors are set on their layers, so they are set again in a new appearance.
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        place()
    }

    /// Where each mark's top is, centered down the rail. Every two are the same step apart, closer
    /// together when there are many, and on the screen's pixels: a step of a fraction of a point,
    /// each mark rounded on its own, sat them by turns closer and farther.
    private var markTops: [CGFloat] {
        guard !marks.isEmpty else { return [] }
        let scale = window?.backingScaleFactor ?? 2
        let room = ((bounds.height - 40) / CGFloat(marks.count) * scale).rounded(.down) / scale
        let slot = min(Self.slot, max(3, room))
        let total = slot * CGFloat(marks.count)
        let top = min(max(0, (middle ?? bounds.height / 2) - total / 2), max(0, bounds.height - total))
            + (slot - Self.thickness) / 2
        // The rail's own top may fall between two pixels.
        let edge = convert(CGPoint.zero, to: nil).y * scale
        let shift = edge - edge.rounded(.down)
        let first = ((top * scale - shift).rounded() + shift) / scale
        return marks.indices.map { first + slot * CGFloat($0) }
    }

    /// 1 at the swell's middle, falling to 0 at its reach either side, the same both ways: round
    /// over the top, then curving in, steep near it and long and low toward the ends, so the swell
    /// rises from the column as a peak; the user asked for it on 2026-11-30 in place of a dome.
    private func nearness(_ y: CGFloat) -> CGFloat {
        let distance = abs(y - motion.swell)
        guard distance < Self.reach else { return 0 }
        // The distance softened near the middle, so the top is round rather than a point.
        func soft(_ d: CGFloat) -> CGFloat { (d * d + Self.round * Self.round).squareRoot() - Self.round }
        return pow(1 - soft(distance) / soft(Self.reach), 3)
    }

    /// The marks as the motion has them now. The one being read is a longer line, which the swell
    /// carries on, longer still, without a step where it passes.
    private func place() {
        let lift = min(1, max(0, motion.lift))
        let line = Self.dot + (Self.width - Self.dot) * lift
        var bright = CGColor.white, read = CGColor.white, faint = CGColor.white
        effectiveAppearance.performAsCurrentDrawingAppearance {
            bright = Theme.t1.cgColor
            read = Theme.t2.cgColor
            faint = Theme.t3.cgColor
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (index, top) in markTops.enumerated() {
            let near = lift * nearness(top + Self.thickness / 2)
            let width = line + Self.swell * near
            let reading = motion.read[index] ?? 0
            let frame = CGRect(x: Self.inset, y: top, width: max(width, width + (Self.readWidth - width) * reading),
                               height: Self.thickness)
            if frame != placed[index] {
                layers[index].frame = frame
                placed[index] = frame
            }
            // Where you are stands above the rest, under the text's brightness, so reading is not
            // drawn to the margin; the dots are fainter still until the pointer comes. The one
            // under it lights up, those near it a little.
            let rest = faint.copy(alpha: 0.3 + 0.15 * lift + 0.2 * near) ?? faint
            let tint = index == pointed ? bright : Self.mix(rest, read, reading)
            if tint != tints[index] {
                layers[index].backgroundColor = tint
                tints[index] = tint
            }
        }
        CATransaction.commit()
    }

    /// Draws the marks as they are now, then steps what is still on its way each frame until it
    /// comes to rest; out of sight, all of it there at once.
    private func move() {
        if window == nil || isHiddenOrHasHiddenAncestor { motion.settle() }
        place()
        guard !motion.isResting, link == nil else { return }
        lastFrame = CACurrentMediaTime()
        let link = displayLink(target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func frame(_ link: CADisplayLink) {
        motion.step(CGFloat(min(1.0 / 30, max(0, link.targetTimestamp - lastFrame))))
        lastFrame = link.targetTimestamp
        place()
        if motion.isResting {
            link.invalidate()
            self.link = nil
        }
    }

    private static func mix(_ from: CGColor, _ to: CGColor, _ amount: CGFloat) -> CGColor {
        guard amount > 0 else { return from }
        guard amount < 1, let space = CGColorSpace(name: CGColorSpace.sRGB),
              let a = from.converted(to: space, intent: .defaultIntent, options: nil)?.components,
              let b = to.converted(to: space, intent: .defaultIntent, options: nil)?.components,
              a.count == b.count else { return to }
        return CGColor(colorSpace: space, components: zip(a, b).map { $0 + ($1 - $0) * amount }) ?? to
    }

    // MARK: Pointer

    private var columnRect: CGRect { CGRect(x: 0, y: 0, width: Self.column, height: bounds.height) }

    private func updateTracking() {
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: columnRect, options: [.mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow], owner: self)
        addTrackingArea(area)
        tracking = area
    }

    /// Only the marks' column takes the pointer; the text under the rest stays selectable.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        return columnRect.contains(local) && !marks.isEmpty ? self : nil
    }

    override func mouseEntered(with event: NSEvent) { point(at: event) }
    override func mouseMoved(with event: NSEvent) { point(at: event) }

    override func mouseExited(with event: NSEvent) {
        motion.leave()
        pointed = nil
        preview.isHidden = true
        move()
    }

    /// The nearest mark to a height down the rail, within its slot and a little more.
    private func mark(near y: CGFloat) -> Int? {
        let middles = markTops.map { $0 + Self.thickness / 2 }
        let nearest = middles.indices.min { abs(middles[$0] - y) < abs(middles[$1] - y) }
        return nearest.flatMap { abs(middles[$0] - y) <= max(8, Self.slot) ? $0 : nil }
    }

    private func point(at event: NSEvent) {
        let y = convert(event.locationInWindow, from: nil).y
        motion.point(at: y)
        let index = mark(near: y)
        if index != pointed {
            pointed = index
            if let index { showPreview(index) } else { preview.isHidden = true }
        }
        move()
    }

    private func showPreview(_ index: Int) {
        let size = preview.set(question: marks[index].text, answer: marks[index].answer,
                               maxWidth: min(Self.previewWidth, bounds.width - Self.column - 12))
        let middle = markTops[index] + Self.thickness / 2
        let y = min(max(4, middle - size.height / 2), bounds.height - size.height - 4)
        preview.frame = CGRect(x: Self.column + 6, y: y, width: size.width, height: size.height)
        preview.isHidden = false
    }

    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard let index = mark(near: convert(event.locationInWindow, from: nil).y), index < marks.count else { return }
        onPick?(marks[index].id)
    }

    override func resetCursorRects() {
        if !marks.isEmpty { addCursorRect(columnRect, cursor: .pointingHand) }
    }

    override func isAccessibilityElement() -> Bool { false }

    /// What a block of an answer says, as plain words; code, tables and pictures say nothing here.
    nonisolated static func words(of block: MarkdownBlock) -> String? {
        let text: String
        switch block {
        case .paragraph(let runs), .heading(_, let runs), .quote(let runs): text = runs.map(\.text).joined()
        case .list(let entries): text = entries.compactMap { $0.paragraphs.first?.map(\.text).joined() }.joined(separator: " ")
        default: return nil
        }
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.isEmpty ? nil : words
    }
}

/// Your message's first line and, under it, the start of the answer, beside the mark pointed at.
private final class PreviewBubble: NSView {
    private let glass = NSGlassEffectView()
    private let text = PreviewText()

    override init(frame: NSRect) {
        super.init(frame: frame)
        // The glass of the other surfaces floating over the text, darker so its lines do not read
        // through.
        glass.cornerRadius = 10
        glass.tintColor = Theme.groundTint
        glass.contentView = text
        addSubview(glass)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// Takes what it says and returns its size, no wider than `maxWidth`.
    func set(question: String, answer: String, maxWidth: CGFloat) -> CGSize {
        text.set(question: question, answer: answer, maxWidth: maxWidth)
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        text.frame = glass.bounds
    }
}

private final class PreviewText: NSView {
    private var question = NSAttributedString()
    private var answer = NSAttributedString()
    private var answerHeight: CGFloat = 0
    private static let padding = NSEdgeInsets(top: 9, left: 12, bottom: 10, right: 12)
    private static let questionLine: CGFloat = 20
    private static let answerLines: CGFloat = 3

    override var isFlipped: Bool { true }

    func set(question text: String, answer reply: String, maxWidth: CGFloat) -> CGSize {
        let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
        question = TextStyles.plain(first, font: Theme.ui(.medium), color: Theme.t1, line: Self.questionLine,
                                    paragraph: TextStyles.paragraph(line: Self.questionLine, wrap: .byTruncatingTail))
        let flat = reply.split(whereSeparator: \.isNewline).joined(separator: " ")
        answer = flat.isEmpty ? NSAttributedString()
            : TextStyles.plain(flat, font: Theme.meta(), color: Theme.t2, line: Theme.metaLine,
                               paragraph: TextStyles.paragraph(line: Theme.metaLine, wrap: .byWordWrapping))
        let sides = Self.padding.left + Self.padding.right
        let width = answer.length == 0 ? min(maxWidth, ceil(LineText.width(question)) + sides) : maxWidth
        let natural = answer.length == 0 ? 0
            : ceil(answer.boundingRect(with: CGSize(width: width - sides, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin]).height)
        answerHeight = min(natural, Theme.metaLine * Self.answerLines)
        needsDisplay = true
        return CGSize(width: width, height: Self.padding.top + Self.questionLine + (answerHeight > 0 ? 4 + answerHeight : 0) + Self.padding.bottom)
    }

    override func draw(_ dirtyRect: NSRect) {
        let inner = bounds.width - Self.padding.left - Self.padding.right
        question.draw(with: CGRect(x: Self.padding.left, y: Self.padding.top, width: inner, height: Self.questionLine),
                      options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        guard answerHeight > 0 else { return }
        answer.draw(with: CGRect(x: Self.padding.left, y: Self.padding.top + Self.questionLine + 4, width: inner, height: answerHeight),
                    options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
    }
}
