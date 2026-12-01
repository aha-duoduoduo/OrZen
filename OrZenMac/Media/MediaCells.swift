import AppKit
import OrZenKit

/// A row that shows media says where each piece is, for the viewer to open from it and close to it.
@MainActor
protocol MediaRow: NSView {
    func frame(ofMedia id: String) -> CGRect?
}

/// One or several pictures, each where the row's layout puts it: a click opens the viewer, a box
/// shows while one loads. A picture that could not be read is a line saying so, alone in its row.
final class ImageCell: TranscriptCell, MediaRow {
    /// A picture clicked, by its place in the row.
    var onOpen: ((Int) -> Void)?
    var onMenu: ((Int) -> NSMenu?)?
    private var shown: [ShownPicture] = []
    private var labels: [NSAttributedString] = []
    /// Under a step, the image starts where the step's text does.
    private var indent: CGFloat = 0

    func configure(_ shown: [ShownPicture], indent: CGFloat = 0) {
        self.shown = shown
        self.indent = indent
        labels = shown.map { LineText.string($0.caption, font: Theme.meta(), color: Theme.t3) }
        setAccessibilityLabel(shown.map(\.spoken).joined(separator: String(localized: "、")))
        needsDisplay = true
        window?.invalidateCursorRects(for: self)
    }

    private func box(_ item: ShownPicture) -> CGRect { item.frame.offsetBy(dx: column.minX + indent, dy: column.minY) }

    func frame(ofMedia id: String) -> CGRect? { shown.first { $0.id == id }.map(box) }

    override func draw(_ dirtyRect: NSRect) {
        for (index, item) in shown.enumerated() {
            let box = box(item)
            if item.failed, shown.count == 1 {
                LineText.draw(labels[index], in: CGRect(x: box.minX, y: column.minY, width: column.width - indent, height: Theme.metaLine))
                continue
            }
            let path = NSBezierPath(roundedRect: box, xRadius: Theme.codeRadius, yRadius: Theme.codeRadius)
            guard let image = item.image else {
                Theme.raise.setFill()
                path.fill()
                LineText.draw(labels[index], in: box.insetBy(dx: 16, dy: 0))
                continue
            }
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            if let underlay = ImageStore.shared.underlay(item.id, onDark: effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua) {
                underlay.setFill()
                path.fill()
            }
            // Filled to its box: in a row of several the box is rounded to whole points.
            image.draw(in: MediaMetrics.filling(image.size, in: box), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            NSGraphicsContext.restoreGraphicsState()
        }
    }

    private func index(at point: NSPoint) -> Int? { shown.firstIndex { box($0).contains(point) } }

    override func mouseDown(with event: NSEvent) {
        guard let index = index(at: convert(event.locationInWindow, from: nil)), !shown[index].failed else {
            return super.mouseDown(with: event)
        }
        onOpen?(index)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        index(at: convert(event.locationInWindow, from: nil)).flatMap { onMenu?($0) } ?? super.menu(for: event)
    }

    override func resetCursorRects() {
        for item in shown where !item.failed { addCursorRect(box(item), cursor: .pointingHand) }
    }

    /// Several pictures are told apart, each its own button.
    override func isAccessibilityElement() -> Bool { shown.count == 1 }
    override func accessibilityRole() -> NSAccessibility.Role? { shown.count == 1 ? .button : .group }
    override func accessibilityPerformPress() -> Bool {
        onOpen?(0)
        return true
    }
    override func accessibilityChildren() -> [Any]? {
        guard shown.count > 1 else { return super.accessibilityChildren() }
        return shown.enumerated().map { index, item in
            let element = PictureElement { [weak self] in self?.onOpen?(index) }
            element.setAccessibilityParent(self)
            element.setAccessibilityRole(.button)
            element.setAccessibilityLabel(item.spoken)
            element.setAccessibilityFrameInParentSpace(box(item))
            return element
        }
    }
}

private final class PictureElement: NSAccessibilityElement {
    private let press: () -> Void
    init(press: @escaping () -> Void) {
        self.press = press
        super.init()
    }
    override func accessibilityPerformPress() -> Bool {
        press()
        return true
    }
}

/// A video: its picture with a button to play it where it is, and how long it runs. Playing, the
/// stage covers the picture; scrolled away, it stops.
final class VideoCell: TranscriptCell, MediaRow {
    private let poster = NSImageView()
    private let button = PlayMark()
    private let length = NSTextField(labelWithString: "")
    private let lengthPill = FillView(fill: MediaInk.pill, radius: 9)
    private var stage: VideoStage?
    private var shown = CGSize.zero
    private var item: MediaItem?
    private var context: MediaContext?
    var onExpand: (() -> Void)?
    var onMenu: (() -> NSMenu?)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        poster.imageScaling = .scaleProportionallyUpOrDown
        poster.wantsLayer = true
        poster.layer?.masksToBounds = true
        poster.layer?.cornerRadius = Theme.codeRadius
        poster.layer?.cornerCurve = .continuous
        poster.layer?.backgroundColor = Theme.raise.cgColor
        addSubview(poster)
        addSubview(button)
        length.font = .monospacedDigitSystemFont(ofSize: Theme.mediaSize, weight: .medium)
        length.textColor = .white
        lengthPill.addSubview(length)
        addSubview(lengthPill)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ item: MediaItem, context: MediaContext, poster image: NSImage?, seconds: Double?, size: CGSize) {
        if self.item?.id != item.id { endStage() }
        self.item = item
        self.context = context
        poster.image = image
        shown = size
        length.stringValue = seconds.map { TimeText.clock(seconds: $0) } ?? ""
        lengthPill.isHidden = seconds == nil
        setAccessibilityLabel(item.name)
        if MediaPlayback.shared.key == item.id, stage == nil, MediaPlayback.shared.isPlaying { startStage() }
        needsLayout = true
    }

    func frame(ofMedia id: String) -> CGRect? { item?.id == id ? box : nil }
    private var box: CGRect { CGRect(x: column.minX, y: column.minY, width: shown.width, height: shown.height) }

    override func layout() {
        super.layout()
        poster.frame = box
        stage?.frame = box
        button.frame = CGRect(x: box.midX - 26, y: box.midY - 26, width: 52, height: 52)
        let width = ceil(length.intrinsicContentSize.width) + 14
        lengthPill.frame = CGRect(x: box.maxX - width - 8, y: box.maxY - 18 - 8, width: width, height: 18)
        length.frame = CGRect(x: 7, y: 1, width: width - 14, height: 16)
    }

    override func mouseDown(with event: NSEvent) {
        guard box.contains(convert(event.locationInWindow, from: nil)) else { return super.mouseDown(with: event) }
        startStage(play: true)
    }

    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() ?? super.menu(for: event) }

    private func startStage(play: Bool = false) {
        guard stage == nil, let item, let context else { return }
        let stage = VideoStage(item: item, context: context, corner: Theme.codeRadius)
        stage.onExpand = onExpand
        stage.frame = box
        addSubview(stage)
        self.stage = stage
        button.isHidden = true
        lengthPill.isHidden = true
        if play { stage.play() }
    }

    private func endStage() {
        guard let stage else { return }
        stage.removeFromSuperview()
        self.stage = nil
        button.isHidden = false
        lengthPill.isHidden = length.stringValue.isEmpty
    }

    /// Off the screen it stops. Going to the viewer, the viewer has it by then.
    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        guard newWindow == nil, let stage else { return }
        if stage.isShowingPlayback, MediaPlayback.shared.isPlaying, !MediaPlayback.shared.isInPicture, MediaPlayback.shared.shownBy === stage { MediaPlayback.shared.pause() }
        endStage()
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        startStage(play: true)
        return true
    }
}

/// A sound, played where it is: a button, a line to move along, the time.
final class AudioCell: TranscriptCell {
    private let box = FillView(fill: Theme.raise, radius: Theme.codeRadius)
    private let button = PlayButton()
    private let scrubber = MediaScrubber()
    private let time = NSTextField(labelWithString: "")
    private let label = NSTextField(labelWithString: "")
    private let speed = RateButton()
    private var item: MediaItem?
    private var context: MediaContext?
    private var shown = CGSize.zero
    private var indent: CGFloat = 0
    private var knownLength: Double = 0

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(box)
        for view in [button, scrubber, time, label, speed] as [NSView] { box.addSubview(view) }
        label.font = Theme.meta(.medium)
        label.textColor = Theme.t1
        label.lineBreakMode = .byTruncatingTail
        time.font = .monospacedDigitSystemFont(ofSize: Theme.mediaSize, weight: .regular)
        time.textColor = Theme.t3
        time.alignment = .right
        button.action = { [weak self] in self?.toggle() }
        scrubber.onChange = { [weak self] fraction, done in
            guard let self, self.isCurrent else { return }
            MediaPlayback.shared.seek(fraction: fraction, exact: done)
        }
        speed.action = { [weak self] in
            MediaPlayback.shared.nextRate()
            self?.update()
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    private var isCurrent: Bool { item != nil && MediaPlayback.shared.key == item?.id }

    func configure(_ item: MediaItem, context: MediaContext, size: CGSize, indent: CGFloat = 0) {
        self.item = item
        self.context = context
        shown = size
        self.indent = indent
        label.stringValue = item.name
        knownLength = ImageStore.shared.note(item.posterKey) ?? 0
        if knownLength == 0 { readLength(item, context) }
        setAccessibilityLabel(item.name)
        MediaPlayback.shared.listen(self) { [weak self] in self?.update() }
        update()
        needsLayout = true
    }

    /// How long it runs, read once from the file's head.
    private func readLength(_ item: MediaItem, _ context: MediaContext) {
        Task { [weak self] in
            guard let seconds = await MediaPlayback.length(of: item, context: context), let self, self.item?.id == item.id else { return }
            self.knownLength = seconds
            self.update()
            self.needsLayout = true
        }
    }

    private func toggle() {
        guard let item, let context else { return }
        MediaPlayback.shared.toggle(item, context: context)
    }

    private func update() {
        let playback = MediaPlayback.shared
        guard isCurrent else {
            button.isPlaying = false
            scrubber.fraction = 0
            speed.isHidden = true
            time.stringValue = knownLength > 0 ? TimeText.clock(seconds: knownLength) : ""
            needsLayout = true
            return
        }
        if playback.duration > 0, knownLength != playback.duration, let item {
            knownLength = playback.duration
            ImageStore.shared.setNote(knownLength, for: item.posterKey)
        }
        button.isPlaying = playback.isPlaying
        if !scrubber.isDragging { scrubber.fraction = playback.fraction }
        speed.isHidden = false
        if speed.rate != playback.rate {
            speed.rate = playback.rate
            needsLayout = true
        }
        let text = playback.progressText
        if text.count != time.stringValue.count { needsLayout = true }
        time.stringValue = text
    }

    override func layout() {
        super.layout()
        box.frame = CGRect(x: column.minX + indent, y: column.minY, width: shown.width, height: shown.height)
        button.frame = CGRect(x: 12, y: (shown.height - 32) / 2, width: 32, height: 32)
        let right = speed.isHidden ? shown.width - 14 : shown.width - 14 - speed.fittingWidth - 4
        speed.frame = CGRect(x: shown.width - 14 - speed.fittingWidth, y: 8, width: speed.fittingWidth, height: 18)
        let timeWidth = ceil(time.intrinsicContentSize.width) + 2
        time.frame = CGRect(x: right - timeWidth, y: 8, width: timeWidth, height: 18)
        label.frame = CGRect(x: 56, y: 8, width: max(0, time.frame.minX - 56 - 8), height: 18)
        scrubber.frame = CGRect(x: 56, y: 28, width: shown.width - 56 - 14, height: 14)
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        toggle()
        return true
    }
}

/// A file: a picture of its first page or a mark for its kind, its name, and what else is known.
final class FileCell: TranscriptCell, MediaRow {
    var onOpen: (() -> Void)?
    var onMenu: (() -> NSMenu?)?
    private let box = FillView(fill: Theme.raise, radius: Theme.codeRadius)
    private let thumbnail = NSImageView()
    private let name = NSTextField(labelWithString: "")
    private let detail = NSTextField(labelWithString: "")
    private var shown = CGSize.zero
    private var id = ""

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(box)
        thumbnail.wantsLayer = true
        thumbnail.layer?.cornerRadius = 6
        thumbnail.layer?.cornerCurve = .continuous
        thumbnail.layer?.masksToBounds = true
        name.font = Theme.meta(.medium)
        name.textColor = Theme.t1
        name.lineBreakMode = .byTruncatingMiddle
        detail.font = .systemFont(ofSize: Theme.mediaSize)
        detail.textColor = Theme.t3
        for view in [thumbnail, name, detail] as [NSView] { box.addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ item: MediaItem, thumbnail image: NSImage?, detail text: String, size: CGSize) {
        id = item.id
        shown = size
        name.stringValue = item.name
        detail.stringValue = text
        let symbol = item.kind == .page ? "safari" : item.kind == .pdf ? "doc.richtext" : "doc"
        thumbnail.image = image ?? Symbol.image(symbol, size: 18, color: Theme.t2)
        thumbnail.imageScaling = image == nil ? .scaleNone : .scaleProportionallyUpOrDown
        setAccessibilityLabel(item.name)
        needsLayout = true
        window?.invalidateCursorRects(for: self)
    }

    func frame(ofMedia id: String) -> CGRect? { id == self.id ? box.frame : nil }

    override func layout() {
        super.layout()
        box.frame = CGRect(x: column.minX, y: column.minY, width: shown.width, height: shown.height)
        thumbnail.frame = CGRect(x: 10, y: 10, width: 36, height: shown.height - 20)
        name.frame = CGRect(x: 56, y: 15, width: shown.width - 56 - 12, height: 18)
        detail.frame = CGRect(x: 56, y: 35, width: shown.width - 56 - 12, height: 16)
    }

    override func mouseDown(with event: NSEvent) {
        guard box.frame.contains(convert(event.locationInWindow, from: nil)) else { return super.mouseDown(with: event) }
        onOpen?()
    }
    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() ?? super.menu(for: event) }
    override func resetCursorRects() { addCursorRect(box.frame, cursor: .pointingHand) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        onOpen?()
        return true
    }
}

/// The round mark over a video not playing yet, on glass.
private final class PlayMark: NSView {
    private let glass = NSGlassEffectView()
    private let shade = NSView()
    private let mark = NSImageView()

    override init(frame: NSRect) {
        super.init(frame: frame)
        glass.cornerRadius = 26
        addSubview(glass)
        shade.wantsLayer = true
        shade.layer?.backgroundColor = MediaInk.underGlass.cgColor
        shade.layer?.cornerRadius = 26
        addSubview(shade)
        mark.image = Symbol.image("play.fill", size: 18, color: .white)
        addSubview(mark)
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        glass.frame = bounds
        shade.frame = bounds
        mark.frame = bounds.offsetBy(dx: 1.5, dy: 0)
    }
}
