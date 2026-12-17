import AppKit

@MainActor
final class MaterialView: WindowPanel {
    let surface: MaterialTuning.Surface
    private(set) var radius: CGFloat
    var onApply: (() -> Void)?
    var highlighted = false { didSet { if highlighted != oldValue { apply() } } }
    var contentView: NSView? {
        didSet {
            oldValue?.removeFromSuperview()
            guard let contentView else { return }
            contentView.autoresizingMask = [.width, .height]
            hold()
        }
    }
    private(set) var isGlass = true
    private let glass = NSGlassEffectView()
    private let frost = NSVisualEffectView()
    private let glassShade: FillView
    private let frostShade: FillView
    private var shade: FillView { isGlass ? glassShade : frostShade }
    private var tuning: Observing?

    private let shape: CGFloat?

    init(_ surface: MaterialTuning.Surface, corners: CGFloat? = nil) {
        self.surface = surface
        shape = corners
        radius = corners ?? surface.radius
        glassShade = FillView(fill: .clear, radius: radius)
        frostShade = FillView(fill: .clear, radius: radius)
        super.init(concentric: surface == .sidebar)
        glass.cornerRadius = radius
        for view in [glass, frost, glassShade, frostShade] as [NSView] { view.autoresizingMask = [.width, .height] }
        glass.contentView = glassShade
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

    override func panelCornersChanged() { if radius != panelRadius { apply() } }

    func refreshRadius() { apply() }

    private func apply() {
        let look = MaterialTuning.look(of: effectiveAppearance)
        let style = MaterialTuning.shared.style(surface, look)
        isGlass = style.glass
        radius = shape ?? (surface == .sidebar ? panelRadius : (isGlass ? surface.radius : style.radius))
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

    private func hold() {
        guard let contentView, contentView.superview !== shade else { return }
        shade.addSubview(contentView)
        contentView.frame = shade.bounds
    }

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
