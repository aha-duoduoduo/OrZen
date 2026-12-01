import AppKit
import OrZenKit
import PDFKit
import VisionKit

/// What the viewer's track and a preview card show: one piece of media, loading itself.
@MainActor
protocol MediaPage: NSView {
    var item: MediaItem { get }
    /// Where the page shows its picture at its fitted size, in its own coordinates.
    var fittedFrame: CGRect { get }
    /// Larger than fits, so a drag or a swipe moves it, not on to the next.
    var isZoomed: Bool { get }
    /// Room kept clear of the viewer's controls when it fits.
    var insets: NSEdgeInsets { get set }
    func showing(_ active: Bool)
    func zoom(by factor: CGFloat)
    func zoomToFit()
}

/// Centers what is smaller than the room, a little lower or higher for what covers the room.
private final class CenteringClip: NSClipView {
    var shift: CGFloat = 0

    override func constrainBoundsRect(_ proposed: NSRect) -> NSRect {
        var rect = super.constrainBoundsRect(proposed)
        guard let document = documentView else { return rect }
        let scale = convert(CGSize(width: 1, height: 1), to: nil).width
        if document.frame.width < rect.width { rect.origin.x = (document.frame.width - rect.width) / 2 }
        if document.frame.height < rect.height { rect.origin.y = (document.frame.height - rect.height) / 2 + shift / max(0.01, scale) }
        return rect
    }
}

/// A picture to look into: pinch or ⌘+ and ⌘− to zoom about the pointer, double-click for its
/// real size and back, two fingers to move it. As it fits, a sideways swipe is the viewer's.
final class ImagePage: NSScrollView, MediaPage, NSDraggingSource {
    let item: MediaItem
    var insets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0) { didSet { fit() } }
    /// A sideways swipe, as the page fits: its phase and how far.
    var onSwipe: ((NSEvent) -> Void)?
    /// Pinched in past fitting.
    var onPinchClosed: (() -> Void)?
    private let picture = NSImageView()
    private let clip = CenteringClip()
    private let context: MediaContext
    private var natural = CGSize(width: 800, height: 600)
    private var fitted: CGFloat = 1
    private var hasFull = false
    private var pinchedIn: CGFloat = 0
    private var outward: URL?
    private var pressed: NSEvent?
    private let overlay = ImageAnalysisOverlayView()
    private let givenFile: URL?

    /// `file`: where it already is, for a card.
    init(item: MediaItem, context: MediaContext, file: URL? = nil) {
        self.item = item
        self.context = context
        self.givenFile = file
        super.init(frame: .zero)
        contentView = clip
        drawsBackground = false
        hasVerticalScroller = true
        hasHorizontalScroller = true
        autohidesScrollers = true
        scrollerStyle = .overlay
        allowsMagnification = true
        minMagnification = 0.02
        maxMagnification = 16
        clip.drawsBackground = false
        picture.imageScaling = .scaleProportionallyUpOrDown
        picture.animates = true
        documentView = picture
        overlay.autoresizingMask = [.width, .height]
        overlay.preferredInteractionTypes = .textSelection
        overlay.trackingImageView = picture
        picture.addSubview(overlay)
        NotificationCenter.default.addObserver(self, selector: #selector(zoomed), name: NSScrollView.didEndLiveMagnifyNotification, object: self)
        let store = ImageStore.shared
        if case .picture(let image) = item.origin {
            show(image, full: true)
        } else {
            if let small = store.image(item.id) { show(small, full: false) }
            if let size = store.size(item.id), size != .zero { natural = size }
            load()
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    private func load() {
        Task { [weak self] in
            guard let self else { return }
            let found = try? await self.context.file(self.item)
            guard let file = self.givenFile ?? found else { return }
            let image = NSImage(contentsOf: file)
            guard let image else { return }
            self.outward = file
            self.show(image, full: true)
            self.readText(from: file)
        }
    }

    /// The full picture takes the place of the row's copy, at the same size, so nothing moves.
    private func show(_ image: NSImage, full: Bool) {
        let size = ImageStore.shared.size(item.id).flatMap { $0 == .zero ? nil : $0 } ?? image.size
        if !hasFull || full {
            hasFull = hasFull || full
            picture.image = image
            picture.wantsLayer = true
            picture.layer?.backgroundColor = ImageStore.shared.underlay(item.id, onDark: true)?.cgColor
        }
        guard size.width > 0, size.height > 0 else { return }
        let first = natural != size || picture.frame.size != size
        natural = size
        if first {
            picture.frame = CGRect(origin: .zero, size: size)
            fit()
        }
    }

    private func readText(from file: URL) {
        guard ImageAnalyzer.isSupported, let image = picture.image else { return }
        Task { [weak self] in
            let analysis = try? await ImageAnalyzer().analyze(image, orientation: .up, configuration: ImageAnalyzer.Configuration([.text]))
            self?.overlay.analysis = analysis
        }
    }

    /// Showing as a whole: the pixels, or the room, whichever is less.
    private func fit() {
        let room = CGSize(width: max(40, bounds.width - insets.left - insets.right), height: max(40, bounds.height - insets.top - insets.bottom))
        let wasFitted = abs(magnification - fitted) < 0.001 || magnification <= fitted
        fitted = min(1, room.width / natural.width, room.height / natural.height)
        minMagnification = min(fitted, 1) * 0.6
        clip.shift = (insets.top - insets.bottom) / 2
        if wasFitted { magnification = fitted }
        clip.setBoundsOrigin(clip.constrainBoundsRect(clip.bounds).origin)
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        if newSize.width > 0 { fit() }
    }

    var fittedFrame: CGRect {
        let size = CGSize(width: natural.width * fitted, height: natural.height * fitted)
        return CGRect(x: insets.left + (bounds.width - insets.left - insets.right - size.width) / 2,
                      y: insets.top + (bounds.height - insets.top - insets.bottom - size.height) / 2, width: size.width, height: size.height)
    }

    var isZoomed: Bool { magnification > fitted + 0.001 }
    func showing(_ active: Bool) { if !active, isZoomed { zoomToFit() } }

    func zoomToFit() {
        NSAnimationContext.runAnimationGroup { $0.duration = 0.22; animator().magnification = fitted }
    }

    func zoom(by factor: CGFloat) {
        let target = min(maxMagnification, max(fitted, magnification * factor))
        NSAnimationContext.runAnimationGroup { $0.duration = 0.16; animator().setMagnification(target, centeredAt: pointerInPicture()) }
    }

    private func pointerInPicture() -> CGPoint {
        guard let window else { return CGPoint(x: natural.width / 2, y: natural.height / 2) }
        return picture.convert(window.mouseLocationOutsideOfEventStream, from: nil)
    }

    @objc private func zoomed() {
        if magnification < fitted { zoomToFit() }
    }

    // MARK: Gestures

    override func magnify(with event: NSEvent) {
        if event.phase == .began { pinchedIn = 0 }
        if magnification <= fitted + 0.001, event.magnification < 0 { pinchedIn -= event.magnification }
        super.magnify(with: event)
        if event.phase == .ended, pinchedIn > 0.25 { onPinchClosed?() }
    }

    override func scrollWheel(with event: NSEvent) {
        if !isZoomed, event.modifierFlags.contains(.command) == false {
            // Nothing to move when it fits: a swipe goes on to the next, and a wheel's turn is lost.
            return onSwipe?(event) ?? ()
        }
        if event.modifierFlags.contains(.command) {
            let delta = event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 0.01 : 0.1)
            return setMagnification(min(maxMagnification, max(fitted, magnification * (1 + delta))), centeredAt: pointerInPicture())
        }
        super.scrollWheel(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            let real = fitted < 1 ? 1 : 2
            let target = isZoomed ? fitted : max(CGFloat(real), fitted * 2)
            NSAnimationContext.runAnimationGroup { $0.duration = 0.24; animator().setMagnification(target, centeredAt: pointerInPicture()) }
            return
        }
        pressed = event
        nextResponder?.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        guard !isZoomed, let pressed, let outward, let copy = MediaItem.named(outward, as: item.fileName) else { return super.mouseDragged(with: event) }
        self.pressed = nil
        let dragged = NSDraggingItem(pasteboardWriter: copy as NSURL)
        let frame = picture.convert(picture.bounds, to: self)
        dragged.setDraggingFrame(frame, contents: picture.image)
        beginDraggingSession(with: [dragged], event: pressed, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
}

/// A PDF to read: its pages one after another, zoomed as a picture is.
final class PDFPage: NSView, MediaPage {
    let item: MediaItem
    var insets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0) { didSet { needsLayout = true } }
    private let view = PDFView()
    private let note = NSTextField(labelWithString: "")
    private let context: MediaContext

    init(item: MediaItem, context: MediaContext, file given: URL? = nil) {
        self.item = item
        self.context = context
        super.init(frame: .zero)
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displaysPageBreaks = true
        view.pageBreakMargins = NSEdgeInsets(top: 0, left: 0, bottom: 8, right: 0)
        view.pageShadowsEnabled = false
        view.backgroundColor = .clear
        addSubview(view)
        note.font = Theme.meta()
        note.textColor = MediaInk.mark
        note.alignment = .center
        note.stringValue = String(localized: "正在读取…")
        addSubview(note)
        Task { [weak self] in
            guard let self else { return }
            do {
                let file = if let given { given } else { try await self.context.file(self.item) }
                guard let document = PDFDocument(url: file) else { throw CocoaError(.fileReadCorruptFile) }
                self.view.document = document
                self.note.isHidden = true
            } catch {
                self.note.stringValue = error.localizedDescription
            }
        }
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    private static let readingWidth: CGFloat = 840
    var fittedFrame: CGRect { view.frame }
    var isZoomed: Bool { true }
    func showing(_ active: Bool) {}
    func zoom(by factor: CGFloat) { view.scaleFactor = min(view.maxScaleFactor, max(view.minScaleFactor, view.scaleFactor * factor)) }
    func zoomToFit() { view.autoScales = true }

    override func layout() {
        super.layout()
        // As wide as is comfortable to read, not as wide as the window.
        let width = min(Self.readingWidth, bounds.width - insets.left - insets.right)
        view.frame = CGRect(x: floor((bounds.width - width) / 2), y: insets.top, width: width, height: bounds.height - insets.top - insets.bottom)
        note.frame = CGRect(x: 16, y: bounds.midY - 10, width: bounds.width - 32, height: 20)
    }
}

/// A video in the viewer: its stage in the room left by the viewer's controls.
final class VideoPage: NSView, MediaPage {
    let item: MediaItem
    var insets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: 0) { didSet { needsLayout = true } }
    let stage: VideoStage

    init(item: MediaItem, context: MediaContext) {
        self.item = item
        stage = VideoStage(item: item, context: context)
        super.init(frame: .zero)
        addSubview(stage)
        guard !item.isWeb else { return }
        // Its shape and first picture, when its row has not asked yet.
        ImageStore.shared.request(item.posterKey, fetch: context.poster(item)) { [weak self] in
            self?.stage.posterArrived()
            self?.needsLayout = true
        }
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    private var shape: CGSize {
        let known = ImageStore.shared.size(item.posterKey).flatMap { $0 == .zero ? nil : $0 }
        return known ?? MediaMetrics.videoShape
    }

    var fittedFrame: CGRect {
        let room = CGSize(width: bounds.width - insets.left - insets.right, height: bounds.height - insets.top - insets.bottom)
        let scale = min(room.width / shape.width, room.height / shape.height)
        let size = CGSize(width: shape.width * scale, height: shape.height * scale)
        return CGRect(x: insets.left + (room.width - size.width) / 2, y: insets.top + (room.height - size.height) / 2, width: size.width, height: size.height)
    }

    var isZoomed: Bool { false }
    func zoom(by factor: CGFloat) {}
    func zoomToFit() {}

    /// Coming up, it shows what plays when that is this, from wherever it played.
    func showing(_ active: Bool) {
        guard stage.isShowingPlayback else { return }
        if active { stage.take() } else if !MediaPlayback.shared.isInPicture { MediaPlayback.shared.pause() }
    }

    override func layout() {
        super.layout()
        stage.frame = fittedFrame
    }
}
