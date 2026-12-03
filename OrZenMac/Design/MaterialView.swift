import AppKit

/// A surface in the system's glass or in a frost, as tuned for it and the appearance in settings
/// (`MaterialTuning`), with the tuned near black or near white over it and its content on that:
/// the window's ground, the sidebar, the composer, a card, the settings window. The glass's own
/// tint color lightens it in the dark, so the shade is a fill inside it.
@MainActor
final class MaterialView: NSView {
    let surface: MaterialTuning.Surface
    /// Its corners now: the surface's own under glass, the tuned ones under a frost.
    private(set) var radius: CGFloat
    /// Its material or corners changed.
    var onApply: (() -> Void)?
    /// Files dragged over it: in the selection's color.
    var highlighted = false { didSet { if highlighted != oldValue { apply() } } }
    var contentView: NSView? {
        didSet {
            oldValue?.removeFromSuperview()
            guard let contentView else { return }
            contentView.autoresizingMask = [.width, .height]
            hold()
        }
    }
    /// A frost or a glass in place.
    private(set) var isGlass = true
    private let glass = NSGlassEffectView()
    private let frost = NSVisualEffectView()
    /// The shade in each, kept there: a view the glass has held and let go of no longer draws, so
    /// only the content moves between them.
    private let glassShade: FillView
    private let frostShade: FillView
    private var shade: FillView { isGlass ? glassShade : frostShade }
    private var tuning: Observing?

    /// Corners of its own, kept under a frost too: a panel drawn in another surface's material.
    private let shape: CGFloat?
    private var sidebarInWindow = true
    /// Keep the latest windowed measurement while the system moves the window into full screen.
    private var windowedSidebarRadius = Theme.sidebarCorner

    init(_ surface: MaterialTuning.Surface, corners: CGFloat? = nil) {
        self.surface = surface
        shape = corners
        radius = corners ?? surface.radius
        glassShade = FillView(fill: .clear, radius: radius)
        frostShade = FillView(fill: .clear, radius: radius)
        super.init(frame: .zero)
        glass.cornerRadius = radius
        for view in [glass, frost, glassShade, frostShade] as [NSView] { view.autoresizingMask = [.width, .height] }
        glass.contentView = glassShade
        // The glass clips what it holds to its shape; under a frost the shade does.
        frostShade.layer?.masksToBounds = true
        frost.addSubview(frostShade)
        addSubview(glass)
        tuning = Observing { [weak self] in self?.apply() }
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        apply()
    }

    @available(macOS 27.0, *)
    override var cornerConfiguration: NSViewCornerConfiguration? {
        if surface == .sidebar, sidebarInWindow { return .uniformCorners(radius: .containerConcentric) }
        return super.cornerConfiguration
    }

    @available(macOS 27.0, *)
    override func viewDidChangeEffectiveCornerRadii() {
        super.viewDidChangeEffectiveCornerRadii()
        if surface == .sidebar { fitSidebarCorners(inWindow: sidebarInWindow) }
    }

    func fitSidebarCorners(inWindow: Bool) {
        if sidebarInWindow != inWindow {
            sidebarInWindow = inWindow
            if #available(macOS 27.0, *) { invalidateCornerConfiguration() }
        }
        if inWindow, let window, !window.styleMask.contains(.fullScreen), let outer = window.windowFrameCornerRadius {
            if #available(macOS 27.0, *), let inset = effectiveCornerRadii?.bottomLeft, inset > 0 {
                windowedSidebarRadius = inset
            } else {
                windowedSidebarRadius = max(0, outer - Theme.sidebarInset)
            }
        }
        if radius != sidebarRadius { apply() }
    }

    private var sidebarRadius: CGFloat { sidebarInWindow ? windowedSidebarRadius : Theme.sidebarCorner }

    func refreshRadius() { apply() }

    private func apply() {
        let look = MaterialTuning.look(of: effectiveAppearance)
        let style = MaterialTuning.shared.style(surface, look)
        isGlass = style.glass
        radius = shape ?? (surface == .sidebar ? sidebarRadius : (isGlass ? surface.radius : style.radius))
        if isGlass {
            if frost.superview != nil { frost.removeFromSuperview() }
            if glass.superview == nil {
                glass.frame = bounds
                addSubview(glass)
            }
            glass.style = style.clear ? .clear : .regular
            glass.tintColor = highlighted ? Theme.sel : nil
            glass.cornerRadius = radius
        } else {
            if glass.superview != nil { glass.removeFromSuperview() }
            if frost.superview == nil {
                frost.frame = bounds
                addSubview(frost)
            }
            frost.material = NSVisualEffectView.Material(rawValue: style.material) ?? .underWindowBackground
            frost.blendingMode = style.behindWindow ? .behindWindow : .withinWindow
            frost.state = style.alwaysActive ? .active : .followsWindowActiveState
            frost.maskImage = Self.mask(radius)
        }
        hold()
        shade.radius = radius
        shade.fill = highlighted && !isGlass ? Theme.sel : MaterialTuning.shade(style, look)
        onApply?()
    }

    /// The content in the shade of the material shown.
    private func hold() {
        guard let contentView, contentView.superview !== shade else { return }
        shade.addSubview(contentView)
        contentView.frame = shade.bounds
    }

    /// The frost's shape: a rounded rectangle stretched from its corners.
    private static func mask(_ radius: CGFloat) -> NSImage? {
        guard radius > 0 else { return nil }
        let side = radius * 2 + 1
        let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        image.resizingMode = .stretch
        return image
    }
}
