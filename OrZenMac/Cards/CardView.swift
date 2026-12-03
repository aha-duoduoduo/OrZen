import AppKit

/// One card: a ground of its own, glass or frost as tuned in settings (`MaterialTuning`), with its
/// title row over what it shows. Behind the front card only its edges show, a little darker the
/// further back it lies; under the pointer it rises to show its title, and a click brings it to the front.
@MainActor
final class CardView: NSView {
    static let headerHeight: CGFloat = 40
    /// A face in the title row's symbol's place, and a harness's mark before its detail.
    static let markSize: CGFloat = 18
    static let detailMarkSize: CGFloat = 12
    var onPick: (() -> Void)?
    var onClose: (() -> Void)? { get { header.onClose } set { header.onClose = newValue } }
    var onAdd: (() -> Void)? { get { header.onAdd } set { header.onAdd = newValue } }
    let stage = FlippedView()
    private let body = FlippedView()
    private let material = MaterialView(.cards)
    /// In full screen there is no desktop behind the window for a frost of it: the picture the
    /// window's ground draws then, under a frost of its own.
    private var standIn: GroundStandIn?
    private let shade = Shade()
    private let header = CardHeader()
    /// 0 at the front, then how far back it lies.
    private(set) var depth = 0
    /// Lifted off what it floats over by a shadow: the front card, and the cards on the move. One
    /// behind at rest shows only its edge, which a shadow would darken from under the card in front.
    var lifted = true { didSet { if lifted != oldValue { updateShadow(animated: true) } } }
    /// Under the last card that shows, out of sight: no body to lay out or draw.
    var buried = false {
        didSet {
            guard buried != oldValue else { return }
            body.isHidden = buried
            showMaterial()
            if buried {
                layer?.shadowPath = CGMutablePath()
                masked = nil
            } else {
                needsLayout = true
            }
        }
    }
    private static let shadowFade: CFTimeInterval = 0.25
    /// Shown at this share of its size, laid out at the full size: a tile.
    var scale: CGFloat = 1 { didSet { if scale != oldValue { needsLayout = true } } }
    /// A tile: a click anywhere on it picks it, and nothing in it takes the pointer.
    var picksOnClick = false { didSet { setAccessibilityRole(picksOnClick || depth > 0 ? .button : .group) } }
    /// Where the cards over it lie, in its own coordinates: it draws only what shows past them, so
    /// a card seen through another does not darken it, and every card shows as the front one does.
    var cutouts: [CGRect] = [] { didSet { if cutouts != oldValue { updateMask() } } }
    private struct MaskGeometry: Equatable {
        let bounds: CGRect
        let body: CGRect
        let radius: CGFloat
        let cutouts: [CGRect]
    }
    private var masked: MaskGeometry?
    private var groundPicture: GroundPicture?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false
        body.wantsLayer = true
        body.layer?.cornerCurve = .continuous
        body.layer?.masksToBounds = true
        shade.alphaValue = 0
        for view in [material, header, stage, shade] as [NSView] { body.addSubview(view) }
        material.onApply = { [weak self] in self?.reshape() }
        reshape()
        addSubview(body)
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        updateShadow(animated: false)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// Its corners follow a frost's tuned ones.
    private func reshape() {
        showMaterial()
        body.layer?.cornerRadius = material.radius
        needsLayout = true
    }

    /// Its ground, unless it is out of sight; the picture under a frost of the desktop behind the
    /// window, in full screen.
    private func showMaterial() {
        let behind = MaterialTuning.shared.style(.cards, in: effectiveAppearance).behindWindow
        let needsPicture = !buried && !material.isGlass && behind
        standIn?.isHidden = !needsPicture
        if needsPicture, let groundPicture { installGround(groundPicture) }
    }

    /// The picture the window's ground draws, or nil once it has gone: the card's fades with it
    /// and leaves, since kept in the card, even unseen, it keeps the desktop from showing through.
    func showGround(_ picture: GroundPicture?) {
        groundPicture = picture
        guard let picture else {
            guard let leaving = standIn else { return }
            standIn = nil
            NSAnimationContext.runAnimationGroup { context in
                context.duration = GroundController.standInFade
                leaving.animator().alphaValue = 0
            } completionHandler: {
                MainActor.assumeIsolated { leaving.removeFromSuperview() }
            }
            return
        }
        let behind = MaterialTuning.shared.style(.cards, in: effectiveAppearance).behindWindow
        guard !buried, !material.isGlass, behind else { return }
        installGround(picture)
    }

    private func installGround(_ picture: GroundPicture) {
        let view = standIn ?? GroundStandIn()
        if standIn == nil {
            standIn = view
            view.frame = body.bounds
            body.addSubview(view, positioned: .above, relativeTo: material)
        }
        view.show(picture)
        placeGround()
    }

    /// The picture stays where it lies on the screen as the card moves over it.
    func placeGround() {
        guard let standIn, !standIn.isHidden, let window else { return }
        let corner = window.convertPoint(toScreen: convert(CGPoint(x: 0, y: bounds.height), to: nil))
        standIn.place(at: corner, scale: scale)
    }

    override func setFrameOrigin(_ newOrigin: NSPoint) {
        super.setFrameOrigin(newOrigin)
        placeGround()
    }

    func show(_ content: CardContent, closable: Bool) {
        header.configure(symbol: content.cardSymbol, face: content.cardFace, title: content.cardTitle, detail: content.cardDetail,
                         detailMark: content.cardDetailMark, actions: content.cardActions, closable: closable)
        setAccessibilityLabel(content.cardTitle)
    }

    /// Moves the card to `depth` in the deck and says how much of it shows over the card in front
    /// while the pointer lifts it (`peek`, nil at rest): its title row at the front, and behind
    /// only while lifted, in what shows of it; its edges darker further back, unless lifted.
    func setDepth(_ next: Int, peek: CGFloat?, animated: Bool) {
        let peek = next == 0 ? nil : peek
        guard next != depth || peek != self.peek else { return }
        let wasShown = depth == 0 || self.peek != nil
        depth = next
        self.peek = peek
        let shown = next == 0 || peek != nil
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let shadeAlpha = peek != nil ? 0 : CGFloat(min(next, CardStackController.behind)) * (dark ? 0.05 : 0.045)
        setAccessibilityRole(next == 0 && !picksOnClick ? .group : .button)
        // Behind, the row shows its mark and title alone, centred in what shows of the card; it
        // moves there at once while hidden, and along with the card once it shows.
        header.quiet = next > 0
        if let peek { headerShift = (peek - Self.headerHeight) / 2 } else if next == 0 { headerShift = 0 }
        placeHeader(animated: animated && wasShown)
        // Behind, its title row is gone for the pointer and VoiceOver too.
        if shown { header.isHidden = false }
        if animated {
            CardMotion.fade(shade, to: shadeAlpha, duration: 0.25)
            guard shown != wasShown else { return }
            let header = header
            CardMotion.fade(header, to: shown ? 1 : 0, duration: shown ? 0.22 : 0.12, delay: next == 0 ? 0.08 : 0) {
                header.isHidden = header.alphaValue == 0
            }
        } else {
            CardMotion.set(shade, alpha: shadeAlpha)
            CardMotion.set(header, alpha: shown ? 1 : 0)
            header.isHidden = !shown
        }
    }

    /// How much of it shows over the card in front while the pointer lifts it.
    private var peek: CGFloat?
    /// How far its title row sits up from its place, centred in what shows of a lifted card.
    private var headerShift: CGFloat = 0

    private func placeHeader(animated: Bool) {
        let frame = CGRect(x: 0, y: headerShift, width: body.bounds.width, height: Self.headerHeight)
        guard animated, header.frame != frame else { return header.frame = frame }
        CardMotion.move(header, to: frame)
    }

    override func layout() {
        super.layout()
        guard !buried else { return }
        // A tile draws its content smaller, laid out at the size of a card.
        body.frame = bounds
        body.setBoundsSize(CGSize(width: bounds.width / scale, height: bounds.height / scale))
        let inside = body.bounds
        for view in [material, standIn, shade].compactMap({ $0 }) as [NSView] { view.frame = inside }
        if header.frame.width != inside.width { header.frame = CGRect(x: 0, y: headerShift, width: inside.width, height: Self.headerHeight) }
        stage.frame = CGRect(x: 0, y: Self.headerHeight, width: inside.width, height: max(0, inside.height - Self.headerHeight))
        for content in stage.subviews { content.frame = stage.bounds }
        placeGround()
        updateMask()
    }

    /// Cuts out what the cards over it cover: its material, and its shadow, which would otherwise
    /// darken the glass of the card in front from under it.
    private func updateMask() {
        guard !buried else { return }
        let geometry = MaskGeometry(bounds: bounds, body: body.bounds, radius: material.radius, cutouts: cutouts)
        guard geometry != masked else { return }
        masked = geometry
        let corner = min(material.radius, bounds.width / 2, bounds.height / 2)
        let outline = CGPath(roundedRect: bounds, cornerWidth: corner, cornerHeight: corner, transform: nil)
        guard !cutouts.isEmpty, let layer = body.layer else {
            body.layer?.mask = nil
            self.layer?.shadowPath = outline
            return
        }
        let mask = (layer.mask as? CAShapeLayer) ?? CAShapeLayer()
        // What any card over it covers is cut out, however they overlap.
        func path(_ cutout: CGRect) -> CGPath {
            let corner = min(material.radius, cutout.width / 2, cutout.height / 2)
            return CGPath(roundedRect: cutout, cornerWidth: corner, cornerHeight: corner, transform: nil)
        }
        let covered = cutouts.dropFirst().reduce(path(cutouts[0])) { $0.union(path($1)) }
        // The cutouts are in the body's bounds, which a tile shows smaller.
        var toView = CGAffineTransform(scaleX: scale, y: scale)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        mask.frame = body.bounds
        mask.path = CGPath(rect: body.bounds, transform: nil).subtracting(covered)
        if layer.mask !== mask { layer.mask = mask }
        self.layer?.shadowPath = covered.copy(using: &toView).map { outline.subtracting($0) } ?? outline
        CATransaction.commit()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        showMaterial()
        updateShadow(animated: false)
    }

    /// Lifted off what it floats over by a soft shadow, as the window's other floating things are.

    private func updateShadow(animated: Bool) {
        guard let layer else { return }
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let opacity: Float = lifted ? (dark ? 0.32 : 0.1) : 0
        layer.shadowColor = NSColor.black.cgColor
        layer.shadowRadius = dark ? 14 : 10
        layer.shadowOffset = CGSize(width: 0, height: -3)
        if animated, opacity != layer.shadowOpacity {
            let fade = CABasicAnimation(keyPath: "shadowOpacity")
            fade.fromValue = (layer.presentation() ?? layer).shadowOpacity
            fade.toValue = opacity
            fade.duration = Self.shadowFade
            fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            layer.add(fade, forKey: "shadowOpacity")
        }
        layer.shadowOpacity = opacity
    }

    // A card behind the front one is picked by a click on what shows of it; the front one keeps
    // clicks on its empty parts from reaching the conversation under it.
    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard depth > 0 || picksOnClick, bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        onPick?()
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !buried, frame.contains(point) else { return nil }
        return depth == 0 && !picksOnClick ? super.hitTest(point) ?? self : self
    }

    override func accessibilityPerformPress() -> Bool {
        guard depth > 0 || picksOnClick else { return false }
        onPick?()
        return true
    }
}

/// Darkens a card further back; clicks pass through it.
private final class Shade: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError() }

    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() { layer?.backgroundColor = NSColor.black.cgColor }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// A card's title row: its mark, its name and a quieter detail, then what acts on it, a new side
/// question and closing it.
@MainActor
private final class CardHeader: NSView, NSViewToolTipOwner {
    var onClose: (() -> Void)?
    var onAdd: (() -> Void)?
    private var symbol = ""
    private let face = PixelFaceView()
    private var title = ""
    private var detail = ""
    private var detailMark: NSImage?
    private var actions: [BarButton] = []
    private let add = BarButton(symbol: StepSymbols.aside, label: String(localized: "新的旁问"), help: String(localized: "新的旁问"), symbolSize: 12)
    private let close = BarButton(symbol: "xmark", label: String(localized: "关闭卡片"), help: String(localized: "关闭卡片"), symbolSize: 11)
    private static let button = CGSize(width: 28, height: 26)
    /// Behind the front card: its mark and title alone, the title running the row's width.
    var quiet = false {
        didSet {
            guard quiet != oldValue else { return }
            needsLayout = true
            // Back at the front, what acts on the card comes in as its content does.
            guard !quiet else { return }
            for button in [close, add] + actions { CardMotion.set(button, alpha: 0); CardMotion.fade(button, to: 1, duration: 0.22, delay: 0.08) }
        }
    }
    private var closable = true

    override init(frame: NSRect) {
        super.init(frame: frame)
        add.action = { [weak self] in self?.onAdd?() }
        close.action = { [weak self] in self?.onClose?() }
        face.isHidden = true
        addSubview(face)
        addSubview(add)
        addSubview(close)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    func configure(symbol: String, face: (face: PixelFace, mood: PixelFace.Mood, seed: Double)?, title: String, detail: String,
                   detailMark: NSImage?, actions: [BarButton], closable: Bool) {
        if actions.map(ObjectIdentifier.init) != self.actions.map(ObjectIdentifier.init) {
            for button in self.actions where !actions.contains(where: { $0 === button }) { button.removeFromSuperview() }
            for button in actions where button.superview !== self { addSubview(button) }
            self.actions = actions
        }
        self.closable = closable
        self.face.isHidden = face == nil
        if let face { self.face.show(face.face, mood: face.mood, seed: face.seed) }
        guard symbol != self.symbol || title != self.title || detail != self.detail || detailMark !== self.detailMark
        else { return needsLayout = true }
        (self.symbol, self.title, self.detail, self.detailMark) = (symbol, title, detail, detailMark)
        needsLayout = true
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        face.frame = CGRect(x: 13, y: ((bounds.height - CardView.markSize) / 2).rounded(), width: CardView.markSize, height: CardView.markSize)
        var right = bounds.width - 8
        close.isHidden = quiet || !closable
        add.isHidden = quiet
        for button in actions { button.isHidden = quiet }
        for button in [close, add] + actions.reversed() where !button.isHidden {
            button.frame = CGRect(x: right - Self.button.width, y: (bounds.height - Self.button.height) / 2,
                                  width: Self.button.width, height: Self.button.height)
            right = button.frame.minX
        }
        // The title is drawn up to the buttons: drawn before the row had its width, it is drawn again.
        if right - 6 != titleRight {
            titleRight = right - 6
            needsDisplay = true
        }
        // The title's tooltip covers the title alone: over the whole row it would show over the
        // buttons in place of theirs. A card behind, risen to show its title, has none.
        let tipRect = quiet ? .zero : CGRect(x: 0, y: 0, width: max(0, right), height: bounds.height)
        if tipRect != titleTipRect {
            if let titleTip { removeToolTip(titleTip) }
            titleTip = tipRect.isEmpty ? nil : addToolTip(tipRect, owner: self, userData: nil)
            titleTipRect = tipRect
        }
    }

    private var titleRight: CGFloat = 0
    private var titleTip: NSView.ToolTipTag?
    private var titleTipRect = CGRect.zero

    func view(_ view: NSView, stringForToolTip tag: NSView.ToolTipTag, point: NSPoint, userData data: UnsafeMutableRawPointer?) -> String {
        title
    }

    override func draw(_ dirtyRect: NSRect) {
        // A subagent's face is a view of its own, moving while it works; other cards draw a symbol.
        if face.isHidden, let mark = Symbol.image(symbol, size: 12, weight: .medium, color: Theme.t2) {
            Symbol.draw(mark, centeredIn: CGRect(x: 14, y: 0, width: 16, height: bounds.height))
        }
        let left: CGFloat = 38
        var x = LineText.draw(LineText.string(title, font: Theme.ui(.semibold), color: Theme.t1),
                              in: CGRect(x: left, y: 0, width: max(0, titleRight - left), height: bounds.height)) + left
        if let detailMark, x + 6 + CardView.detailMarkSize < titleRight {
            x += 8
            detailMark.draw(in: CGRect(x: x, y: ((bounds.height - CardView.detailMarkSize) / 2).rounded(), width: CardView.detailMarkSize, height: CardView.detailMarkSize))
            x += CardView.detailMarkSize - 2
        }
        if !detail.isEmpty, x + 6 < titleRight {
            x += 6
            LineText.draw(LineText.string(detail, font: .monospacedDigitSystemFont(ofSize: Theme.capSize, weight: .regular), color: Theme.t3),
                          in: CGRect(x: x, y: 0, width: titleRight - x, height: bounds.height))
        }
    }

    // Empty parts of the row take the click, so it does not fall to the card's content.
    override func mouseDown(with event: NSEvent) {}
}
