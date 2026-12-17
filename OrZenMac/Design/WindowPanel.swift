import AppKit
import SwiftUI

@MainActor
class WindowPanel: NSView {
    private let concentric: Bool
    private var inWindow = true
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
