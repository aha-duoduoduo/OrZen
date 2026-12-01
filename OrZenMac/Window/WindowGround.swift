import AppKit

/// The window's ground under everything: the desktop behind the window, blurred and darkened,
/// so the sidebar's glass and the transcript stand on one frosted surface. With "Reduce
/// transparency" on, the system draws it solid. The top row lies over the columns.
///
/// Going into or out of full screen the window resizes itself (see `MainWindowController`).
/// The ground then rounds its own corners between the window's and none, since the system
/// switches them only at the end. From the start of going into full screen until the window is
/// back, it draws the desktop picture itself: the full-screen space is black while it comes,
/// and the system does not always put the desktop behind a full-screen window after (on an
/// external display it stayed a flat gray, and the frosted ground read as if the picture had
/// changed).
final class GroundController: NSViewController {
    /// The picture the ground draws while it has one, or nil: what else has a frosted ground of
    /// its own (the cards) draws it too, with nothing of the desktop behind the window to frost.
    var onPicture: ((GroundPicture?) -> Void)?
    static let standInFade: TimeInterval = 0.5
    private let content: NSViewController
    private let topBar: TopBar
    /// What fills the window, under the top row.
    private var filling: [NSView] = []
    /// Only the picture: the glass and the shade over it frost it.
    private let standIn = GroundStandIn(frosted: false)
    private let picture = DesktopPicture()

    init(content: NSViewController, topBar: TopBar) {
        self.content = content
        self.topBar = topBar
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        picture.onLoad = { [weak self] in self?.refreshStandIn() }
        // A picture that follows the appearance turns with the system's.
        DistributedNotificationCenter.default().addObserver(self, selector: #selector(systemAppearanceChanged), name: .init("AppleInterfaceThemeChangedNotification"), object: nil)
    }

    @objc private func systemAppearanceChanged() {
        guard standIn.alphaValue > 0, let screen = view.window?.screen else { return }
        picture.load(for: screen)
    }

    override func loadView() {
        let root = NSView()
        root.wantsLayer = true
        // The system's glass over the whole window, under the window's shade: the desktop shows
        // through the reading area, blurred, as Preview's window shows a night wallpaper's
        // lights; the sidebar's glass, on this one, is a step more solid (2026-11-11, as the
        // user asked: the body more see-through, the sidebars less). A frost showed nothing of
        // the desktop at all over a dark wallpaper. In full screen, with no desktop behind the
        // window, the glass shows the desktop picture under it. Its material, shade and style as
        // tuned in settings (`MaterialTuning`), a frost among them to try.
        let glass = MaterialView(.ground)
        standIn.alphaValue = 0
        addChild(content)
        for view in [standIn, glass, content.view] {
            view.autoresizingMask = [.width, .height]
            root.addSubview(view)
            filling.append(view)
        }
        root.addSubview(topBar)
        view = root
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        let bounds = view.bounds
        // Its own alone: picture in picture puts a view of the system's here, which sizes itself,
        // and setting it here too would never settle.
        for subview in filling { subview.frame = bounds }
        topBar.frame = CGRect(x: 0, y: bounds.height - Theme.topBar, width: bounds.width, height: Theme.topBar)
        if standIn.alphaValue > 0, let window = view.window { standIn.place(at: window.frame.origin) }
    }

    // MARK: Full screen

    /// Reads the desktop picture of the window's screen, ahead of going into full screen.
    func prepare() {
        if let screen = view.window?.screen { picture.load(for: screen) }
    }

    /// Shown at once as the window starts into full screen, before the space behind it turns
    /// black, and kept until it is back: the desktop picture where it lies, under the same
    /// material, or the same over black until the picture is read.
    func holdStandIn() {
        guard let window = view.window, let screen = window.screen else { return }
        if picture.current(for: screen) == nil { picture.load(for: screen) }
        standIn.alphaValue = 1
        refreshStandIn()
    }

    /// The picture read, or another one now, where it lies.
    private func refreshStandIn() {
        guard standIn.alphaValue > 0, let window = view.window, let screen = window.screen ?? NSScreen.main else { return }
        let shown = GroundPicture(snapshot: picture.current(for: screen), screen: screen.frame)
        standIn.show(shown)
        standIn.place(at: window.frame.origin)
        onPicture?(shown)
    }

    /// Fades once the window is back over the desktop, a moment after the transition ends.
    func releaseStandIn() {
        guard standIn.alphaValue > 0 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self else { return }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = Self.standInFade
                self.standIn.animator().alphaValue = 0
            }
            self.onPicture?(nil)
        }
    }

    /// Clips the ground to `radius` at once, or animates there from `from` over `duration`.
    func roundCorners(to radius: CGFloat, from: CGFloat? = nil, duration: TimeInterval = 0) {
        guard let layer = view.layer else { return }
        layer.cornerCurve = .continuous
        layer.masksToBounds = true
        layer.cornerRadius = radius
        guard let from, duration > 0 else { return }
        let animation = CABasicAnimation(keyPath: "cornerRadius")
        animation.fromValue = from
        animation.toValue = radius
        animation.duration = duration
        animation.timingFunction = Theme.transitionTiming
        layer.add(animation, forKey: "cornerRadius")
    }

    /// The system's corners are in place again; the ground stops clipping.
    func endCorners() {
        view.layer?.masksToBounds = false
        view.layer?.cornerRadius = 0
    }
}

/// The desktop picture the ground draws in place of the desktop, and the screen it lies on.
struct GroundPicture {
    var snapshot: DesktopPicture.Snapshot?
    var screen: CGRect
}

/// The ground as it will look on the full-screen space: the desktop picture where it lies on
/// the screen, under the ground's material and tint, blended inside the window. Without a
/// picture, the same over black, as the space looks before its picture comes.
final class GroundStandIn: NSView {
    private let backdrop = NSView()
    private let material = NSVisualEffectView()
    private let tint = FillView(fill: Theme.groundTint)
    /// Where the picture lies, in screen coordinates.
    private var pictureRect: CGRect?

    /// `frosted`: under the ground's material and shade of its own, as a card draws it; without,
    /// the picture alone, as the window's glass frosts it.
    init(frosted: Bool = true) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.black.cgColor
        backdrop.wantsLayer = true
        backdrop.layer?.contentsGravity = .resize
        material.material = .underWindowBackground
        material.blendingMode = .withinWindow
        material.state = .active
        addSubview(backdrop)
        if frosted { for view in [material, tint] { addSubview(view) } }
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ picture: GroundPicture) {
        layer?.backgroundColor = (picture.snapshot?.fill ?? .black).cgColor
        backdrop.layer?.contents = picture.snapshot?.image
        pictureRect = picture.snapshot?.rect(on: picture.screen)
    }

    /// Keeps the picture still on the screen while the window moves and grows over it: `origin`
    /// is where this view's lower left corner lies on the screen, and it shows at `scale` of its
    /// size (a card made a tile).
    func place(at origin: CGPoint, scale: CGFloat = 1) {
        guard let pictureRect else {
            backdrop.frame = .zero
            return
        }
        backdrop.frame = CGRect(x: (pictureRect.minX - origin.x) / scale, y: (pictureRect.minY - origin.y) / scale,
                                width: pictureRect.width / scale, height: pictureRect.height / scale)
    }

    override func layout() {
        super.layout()
        material.frame = bounds
        tint.frame = bounds
    }
}
