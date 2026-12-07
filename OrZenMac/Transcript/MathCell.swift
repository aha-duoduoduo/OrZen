import AppKit
import SwaTex
import SwaTexRender

/// A standalone display LaTeX formula (`$$...$$` or `\[...\]`): centered in the reading column
/// when it fits, scrolled sideways with soft edge fades when wider than the column.
final class MathCell: TranscriptCell {
    private let scroll = SidewaysScrollView()
    private let container = FlippedMathCanvas()
    private let mathView = SwaTexView()
    private var latex = ""
    private var raw = ""
    private var formulaSize = CGSize.zero
    private var answer: (() -> String?)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        scroll.drawsBackground = false
        scroll.clipsToBounds = true
        scroll.hasHorizontalScroller = true
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.horizontalScrollElasticity = .allowed
        scroll.verticalScrollElasticity = .none
        scroll.wantsLayer = true
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolledSideways),
                                               name: NSView.boundsDidChangeNotification, object: scroll.contentView)
        mathView.mathStyle = .display
        mathView.padding = 0
        mathView.color = Theme.t1
        container.addSubview(mathView)
        scroll.documentView = container
        addSubview(scroll)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(latex: String, raw: String, answer: (() -> String?)?) {
        let changed = latex != self.latex
        self.latex = latex
        self.raw = raw
        self.answer = answer
        let fontSize = MathRenderer.displayFontSize()
        mathView.latex = latex
        mathView.fontSize = fontSize
        mathView.color = Theme.t1
        let metrics = MathRenderer.displayMetrics(latex, fontSize: fontSize)
        formulaSize = CGSize(width: ceil(metrics?.width ?? 1), height: ceil(metrics?.height ?? Theme.readLine))
        setAccessibilityValue(raw)
        if changed { scroll.contentView.scroll(to: .zero) }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let pad = MathRenderer.blockPadding
        let width = max(0, column.width)
        let height = formulaSize.height
        scroll.frame = CGRect(x: column.minX, y: column.minY + pad.top, width: width, height: height)
        let docWidth = max(width, formulaSize.width + 2)
        container.frame = CGRect(x: 0, y: 0, width: docWidth, height: height)
        let mathX = formulaSize.width <= width ? floor((width - formulaSize.width) / 2) : 0
        mathView.frame = CGRect(x: mathX, y: 0, width: formulaSize.width, height: height)
        updateEdges()
    }

    @objc private func scrolledSideways() { updateEdges() }

    private func updateEdges() {
        guard let layer = scroll.layer else { return }
        let mask = (layer.mask as? CAGradientLayer) ?? CAGradientLayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard CodeMetrics.fadeEdges(mask, width: scroll.bounds.width, codeWidth: formulaSize.width,
                                    scrolled: scroll.contentView.bounds.minX) else {
            if layer.mask != nil { layer.mask = nil }
            return
        }
        mask.frame = layer.bounds
        layer.mask = mask
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = NSMenu()
        let rawText = raw
        menu.addItem(ActionItem(String(localized: "拷贝公式")) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(rawText, forType: .string)
        })
        if let whole = answer?(), !whole.isEmpty {
            menu.addItem(ActionItem(String(localized: "拷贝整条回答")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(whole, forType: .string)
            })
        }
        return menu
    }
}

private final class FlippedMathCanvas: NSView {
    override var isFlipped: Bool { true }
}
