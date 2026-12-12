import AppKit
import SwiftUI

/// A panel standing `Theme.sidebarInset` in from its window's edges, its corners concentric with
/// the window's: the main window's sidebar and the settings window's list. macOS 27 gives the
/// concentric radius itself; on macOS 26 it is the window's less the inset.
@MainActor
class WindowPanel: NSView {
    /// A material that is not at the window's edge (the composer, a card) keeps corners of its own.
    private let concentric: Bool
    private var inWindow = true
    /// Keep the latest windowed measurement while the system moves the window into full screen.
    private var windowedRadius = Theme.sidebarCorner

    var panelRadius: CGFloat { inWindow ? windowedRadius : Theme.sidebarCorner }

    init(concentric: Bool) {
        self.concentric = concentric
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The corners were measured again: draw `panelRadius`.
    func panelCornersChanged() {}

    @available(macOS 27.0, *)
    override var cornerConfiguration: NSViewCornerConfiguration? {
        if concentric, inWindow { return .uniformCorners(radius: .containerConcentric) }
        return super.cornerConfiguration
    }

    @available(macOS 27.0, *)
    override func viewDidChangeEffectiveCornerRadii() {
        super.viewDidChangeEffectiveCornerRadii()
        if concentric { fitPanelCorners(inWindow: inWindow) }
    }

    func fitPanelCorners(inWindow: Bool) {
        if self.inWindow != inWindow {
            self.inWindow = inWindow
            if #available(macOS 27.0, *) { invalidateCornerConfiguration() }
        }
        if inWindow, let window, !window.styleMask.contains(.fullScreen), let outer = window.windowFrameCornerRadius {
            if #available(macOS 27.0, *), let inset = effectiveCornerRadii?.bottomLeft, inset > 0 {
                windowedRadius = inset
            } else {
                windowedRadius = max(0, outer - Theme.sidebarInset)
            }
        }
        panelCornersChanged()
    }
}

/// The settings window's list lies on this, a plain fill; that window never goes full screen.
struct SettingsListPanel: NSViewRepresentable {
    func makeNSView(context: Context) -> Panel { Panel() }
    func updateNSView(_ panel: Panel, context: Context) {}

    final class Panel: WindowPanel {
        private let fill = FillView(fill: Theme.raise)

        init() {
            super.init(concentric: true)
            addSubview(fill)
        }
        required init?(coder: NSCoder) { fatalError() }

        /// The rows over it and the window's drag by its background are SwiftUI's.
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func layout() {
            super.layout()
            fill.frame = bounds
            fitPanelCorners(inWindow: true)
        }

        override func panelCornersChanged() { fill.radius = panelRadius }
    }
}

extension NSWindow {
    /// The system gives the content root the window's shape. On macOS 26 the bottom edge of the
    /// safe area can be inset for the same corner, clear of the titlebar controls.
    var windowFrameCornerRadius: CGFloat? {
        guard let contentView else { return nil }
        if #available(macOS 27.0, *), let radius = contentView.effectiveCornerRadii?.bottomLeft, radius > 0 {
            return radius
        }
        let adapted = contentView.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
        let ordinary = contentView.edgeInsets(for: .safeArea(cornerAdaptation: nil))
        let radius = adapted.bottom - ordinary.bottom
        return radius > 0 ? radius : nil
    }
}
