import AppKit
import OrZenKit

/// The composer turned into the harness's strip, opened from the harness button: the machine's
/// harnesses as marks at the left, the models of the one in use beside them, a paperclip to add
/// files or folders and the permission's shield at the right. A click on a mark switches the
/// harness, on a model takes it; the shield puts the permissions where the models were. ← → step
/// through them, taking one once they rest on it; Tab to the next harness, Return takes where they
/// went and puts the composer back, Escape puts it back without.
@MainActor
final class ModelStrip: NSView {
    struct Content {
        var agents: [AgentInfo]
        var current: String?
        /// The harness in use, even when hidden from the strip, so its models still show.
        var currentAgent: AgentInfo? = nil
        var chosen: String?
        var modes: [PermissionMode]
        var mode: String?
        var folders: Bool
        var place: Place
    }

    /// Where a choice made in the strip goes: the conversation (none for a new one), its host and
    /// its harness.
    struct Place: Equatable {
        var host: String?
        var conversation: String?
        var draft = 0
        var agent: String?
    }

    /// The place on screen now, asked again as a choice the arrows made is taken.
    var place: (() -> Place)?

    var onAgent: ((String) -> Void)?
    var onModel: ((_ agent: String, _ model: String?) -> Void)?
    var onMode: ((String) -> Void)?
    var onAttach: (() -> Void)?
    var onDone: (() -> Void)?

    private enum Part: Equatable { case agent(Int), pill(Int), attach, shield }

    private struct Pill {
        var title: String
        var model: String?
        var mode: String?
        var older = false
        var warm = false
        var width: CGFloat = 0
    }

    private var content: Content?
    private var showsModes = false
    private var showsOlder = false
    private var pills: [Pill] = []
    private var picked: Int?
    /// Where the arrows went and nothing is taken yet: taking each model on the way would bill for
    /// those that need extra usage.
    private var moved: Pill?
    private var rest: DispatchWorkItem?
    private static let restBeforeTaking: TimeInterval = 1
    private var hovered: Part? { didSet { if hovered != oldValue { hoverMoved() } } }
    private var scroll: CGFloat = 0
    private var reveal: CGFloat = 1
    private var link: CADisplayLink?
    private var revealStart: CFTimeInterval = 0
    private var hovering = false
    private var closeWhenLeft = false
    private var doneSoon: DispatchWorkItem?

    private static let control = Theme.control
    private static let pillHeight: CGFloat = 28
    private static let pillPadding: CGFloat = 12
    private static let gap: CGFloat = 2
    private static let inset: CGFloat = 4

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    var width: CGFloat = 0 {
        didSet {
            guard width != oldValue else { return }
            clampScroll()
            needsDisplay = true
        }
    }

    func open(_ content: Content, width: CGFloat) {
        self.width = width
        showsModes = false
        showsOlder = false
        closeWhenLeft = false
        doneSoon?.cancel()
        fill(content)
        scroll = 0
        revealPicked()
        reveal = 0
        revealStart = CACurrentMediaTime()
        startLink()
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel(String(localized: "Harness 与模型"))
    }

    func update(_ content: Content) {
        fill(content)
        needsDisplay = true
    }

    func close() {
        dropMoved()
        closeWhenLeft = false
        doneSoon?.cancel()
        link?.invalidate()
        link = nil
    }

    private func fill(_ content: Content) {
        if self.content?.place != content.place {
            dropMoved()
            pressed = nil
        }
        self.content = content
        let agent = content.currentAgent ?? content.agents.first { $0.id == content.current }
        if showsModes {
            let current = content.mode ?? content.modes.first?.id
            pills = content.modes.map { mode in
                Pill(title: mode.displayName(agent: agent?.id ?? ""), mode: mode.id, warm: ComposerSettings.isOpen(mode.id))
            }
            picked = pills.firstIndex { $0.mode == current }
        } else {
            let (listed, chosen) = Self.modelPills(agent, chosen: content.chosen, showsOlder: showsOlder)
            pills = listed
            let unlisted = content.currentAgent?.hiddenModels?.contains { $0.id == chosen } == true
            picked = pills.firstIndex { $0.model == chosen } ?? (pills.isEmpty || unlisted ? nil : 0)
        }
        if let moved { picked = pills.firstIndex { $0.model == moved.model && $0.mode == moved.mode } ?? picked }
        for index in pills.indices {
            pills[index].width = ceil(LineText.width(LineText.string(pills[index].title, font: Theme.ui(), color: Theme.t1))) + Self.pillPadding * 2
        }
        makeElements()
    }

    private static func modelPills(_ agent: AgentInfo?, chosen: String?, showsOlder: Bool) -> (pills: [Pill], picked: String?) {
        guard let agent, !agent.models.isEmpty else { return ([], nil) }
        let (recent, older, picked) = ComposerSettings.modelChoices(agent, chosen: chosen)
        let pill = { (choice: ComposerSettings.ModelChoice) in Pill(title: choice.title, model: choice.id) }
        var pills = recent.map(pill)
        if !older.isEmpty {
            pills += showsOlder ? older.map(pill) : [Pill(title: String(localized: "更早…"), older: true)]
        }
        return (pills, picked)
    }

    private var agents: [AgentInfo] { content?.agents ?? [] }

    private func agentFrame(_ index: Int) -> CGRect {
        CGRect(x: Self.inset + CGFloat(index) * (Self.control + Self.gap), y: (bounds.height - Self.control) / 2, width: Self.control, height: Self.control)
    }

    private var divider: CGFloat { agentFrame(max(0, agents.count - 1)).maxX + 7 }

    private var shieldFrame: CGRect {
        CGRect(x: width - Self.inset - Self.control, y: (bounds.height - Self.control) / 2, width: Self.control, height: Self.control)
    }

    private var attachFrame: CGRect { shieldFrame.offsetBy(dx: -(Self.control + Self.gap), dy: 0) }

    private var track: CGRect {
        CGRect(x: divider + 6, y: 0, width: max(0, attachFrame.minX - 8 - divider - 6), height: bounds.height)
    }

    private var pillsWidth: CGFloat { pills.reduce(0) { $0 + $1.width } + CGFloat(max(0, pills.count - 1)) * Self.gap }

    private func pillFrame(_ index: Int) -> CGRect {
        let x = pills[..<index].reduce(0) { $0 + $1.width + Self.gap }
        return CGRect(x: track.minX + x - scroll, y: (bounds.height - Self.pillHeight) / 2, width: pills[index].width, height: Self.pillHeight)
    }

    private func clampScroll() {
        scroll = max(0, min(scroll, pillsWidth - track.width))
    }

    private func revealPicked() {
        guard let picked, pills.indices.contains(picked) else { return clampScroll() }
        let frame = pillFrame(picked)
        if frame.maxX > track.maxX { scroll += frame.maxX - track.maxX + 24 }
        if frame.minX < track.minX { scroll -= track.minX - frame.minX + 24 }
        clampScroll()
    }

    private func part(at point: CGPoint) -> Part? {
        for index in agents.indices where agentFrame(index).contains(point) { return .agent(index) }
        if shieldFrame.contains(point) { return .shield }
        if attachFrame.contains(point) { return .attach }
        guard track.contains(point) else { return nil }
        for index in pills.indices where pillFrame(index).contains(point) { return .pill(index) }
        return nil
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext, let content else { return }
        // Each part comes out after the one before it, from the harness button.
        var order: CGFloat = 0
        func shown(_ draw: () -> Void) {
            let alpha = min(1, max(0, (reveal - order * 0.05) / 0.5))
            order += 1
            guard alpha > 0 else { return }
            context.saveGState()
            context.setAlpha(alpha)
            context.translateBy(x: (1 - alpha) * -10, y: 0)
            draw()
            context.restoreGState()
        }
        for (index, agent) in agents.enumerated() {
            let frame = agentFrame(index)
            let mine = agent.id == content.current
            let lit = hovered == .agent(index) && agent.available
            shown {
                if mine || lit {
                    (mine ? Theme.sel.blended(withFraction: 0.5, of: Theme.t3) ?? Theme.sel : Theme.sel).setFill()
                    NSBezierPath(ovalIn: frame).fill()
                }
                let color = mine || lit ? Theme.t1 : agent.available ? Theme.t3 : Theme.faint
                let size: CGFloat = 15
                HarnessIcon.image(agent: agent.id, size: size, color: color)
                    .draw(in: CGRect(x: frame.midX - size / 2, y: frame.midY - size / 2, width: size, height: size))
            }
        }
        shown {
            Theme.line.setFill()
            CGRect(x: divider, y: (bounds.height - 18) / 2, width: 1, height: 18).fill()
        }
        drawPills(context, after: &order)
        shown { drawIcon(showsModes ? "shield.fill" : "shield", in: shieldFrame, lit: showsModes || hovered == .shield,
                         color: ComposerSettings.isOpen(content.mode ?? "") ? Theme.warm : nil) }
        shown { drawIcon("paperclip", in: attachFrame, lit: hovered == .attach, color: nil) }
    }

    private func drawPills(_ context: CGContext, after order: inout CGFloat) {
        let track = self.track
        context.saveGState()
        context.clip(to: track)
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        for index in pills.indices {
            let frame = pillFrame(index)
            let alpha = min(1, max(0, (reveal - order * 0.05) / 0.5))
            order += 1
            guard frame.maxX > track.minX, frame.minX < track.maxX, alpha > 0 else { continue }
            let pill = pills[index]
            let taken = index == picked
            let lit = hovered == .pill(index)
            context.saveGState()
            context.setAlpha(alpha)
            context.translateBy(x: (1 - alpha) * -10, y: 0)
            if taken || lit {
                (taken ? Theme.sel : Theme.hover).setFill()
                NSBezierPath(roundedRect: frame, xRadius: frame.height / 2, yRadius: frame.height / 2).fill()
            }
            let color = pill.warm && taken ? Theme.warm : taken ? Theme.t1 : lit ? Theme.t2 : Theme.t3
            LineText.draw(LineText.string(pill.title, font: Theme.ui(), color: color), width: pill.width - Self.pillPadding * 2,
                          in: frame.insetBy(dx: Self.pillPadding, dy: 0))
            context.restoreGState()
        }
        context.setBlendMode(.destinationOut)
        let fade: CGFloat = 28
        let space = CGColorSpaceCreateDeviceGray()
        if let gradient = CGGradient(colorsSpace: space, colors: [CGColor(gray: 0, alpha: 1), CGColor(gray: 0, alpha: 0)] as CFArray, locations: [0, 1]) {
            if scroll > 0.5 {
                context.drawLinearGradient(gradient, start: CGPoint(x: track.minX, y: 0), end: CGPoint(x: track.minX + fade, y: 0), options: [])
            }
            if scroll < pillsWidth - track.width - 0.5 {
                context.drawLinearGradient(gradient, start: CGPoint(x: track.maxX, y: 0), end: CGPoint(x: track.maxX - fade, y: 0), options: [])
            }
        }
        context.endTransparencyLayer()
        context.restoreGState()
    }

    private func drawIcon(_ name: String, in frame: CGRect, lit: Bool, color: NSColor?) {
        if lit {
            Theme.sel.setFill()
            NSBezierPath(ovalIn: frame).fill()
        }
        guard let image = Symbol.image(name, size: 13, weight: .medium, color: color ?? (lit ? Theme.t1 : Theme.t2)) else { return }
        Symbol.draw(image, centeredIn: frame)
    }

    private func take(_ part: Part) {
        dropMoved()
        guard let content, place?() == content.place else { return }
        switch part {
        case .agent(let index):
            guard agents[index].available, agents[index].id != content.current else { return }
            showsModes = false
            showsOlder = false
            scroll = 0
            onAgent?(agents[index].id)
        case .pill(let index):
            let pill = pills[index]
            if pill.older {
                showsOlder = true
                fill(content)
                needsDisplay = true
            } else if let mode = pill.mode {
                picked = index
                revealPicked()
                onMode?(mode)
                closeSoon()
            } else if let agent = content.current {
                picked = index
                revealPicked()
                onModel?(agent, pill.model)
                closeSoon()
            }
        case .shield:
            showsModes.toggle()
            showsOlder = false
            fill(content)
            scroll = 0
            revealPicked()
            needsDisplay = true
        case .attach:
            onAttach?()
        }
    }

    private func closeSoon() {
        needsDisplay = true
        doneSoon?.cancel()
        let done = DispatchWorkItem { [weak self] in
            guard let self else { return }
            if self.hovering { self.closeWhenLeft = true } else { self.onDone?() }
        }
        doneSoon = done
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: done)
    }

    private var pressed: Part?

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        pressed = part(at: convert(event.locationInWindow, from: nil))
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        guard let part = part(at: convert(event.locationInWindow, from: nil)), part == pressed else { return }
        take(part)
    }

    override func scrollWheel(with event: NSEvent) {
        let delta = abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) ? event.scrollingDeltaX : event.scrollingDeltaY
        guard pillsWidth > track.width else { return super.scrollWheel(with: event) }
        scroll -= delta * (event.hasPreciseScrollingDeltas ? 1 : 8)
        clampScroll()
        hovered = part(at: convert(event.locationInWindow, from: nil))
        needsDisplay = true
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 123, 124:
            let choosable = pills.indices.filter { !pills[$0].older }
            guard !choosable.isEmpty else { return }
            let at = picked.flatMap { choosable.firstIndex(of: $0) } ?? 0
            let next = choosable[max(0, min(choosable.count - 1, at + (event.keyCode == 124 ? 1 : -1)))]
            guard next != picked else { return }
            picked = next
            revealPicked()
            needsDisplay = true
            moved = pills[next]
            rest?.cancel()
            let item = DispatchWorkItem { [weak self] in self?.takeMoved() }
            rest = item
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.restBeforeTaking, execute: item)
        case 48:
            let available = agents.indices.filter { agents[$0].available }
            guard !available.isEmpty else { return }
            let backward = event.modifierFlags.contains(.shift)
            if let at = available.firstIndex(where: { agents[$0].id == content?.current }) {
                guard available.count > 1 else { return }
                let step = backward ? available.count - 1 : 1
                take(.agent(available[(at + step) % available.count]))
            } else {
                take(.agent(backward ? available[available.count - 1] : available[0]))
            }
        case 36, 76:
            takeMoved()
            onDone?()
        case 53:
            dropMoved()
            onDone?()
        default:
            super.keyDown(with: event)
        }
    }

    private func takeMoved() {
        rest?.cancel()
        rest = nil
        guard let pill = moved, let content else { return }
        moved = nil
        // Left meanwhile, its choice is dropped: taken now it would change the conversation come to.
        guard place?() == content.place else { return }
        if let mode = pill.mode, mode != content.mode {
            onMode?(mode)
        } else if pill.mode == nil, pill.model != content.chosen, let agent = content.current {
            onModel?(agent, pill.model)
        }
    }

    /// Also as the strip begins to fold away: the choice must not be taken during the animation.
    func dropMoved() {
        rest?.cancel()
        rest = nil
        moved = nil
    }

    private var pointerArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if pointerArea == nil {
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self)
            addTrackingArea(area)
            pointerArea = area
        }
        if let window { hovering = bounds.contains(convert(window.mouseLocationOutsideOfEventStream, from: nil)) }
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }

    override func mouseMoved(with event: NSEvent) {
        hovered = part(at: convert(event.locationInWindow, from: nil))
    }

    override func mouseExited(with event: NSEvent) {
        hovering = false
        hovered = nil
        guard closeWhenLeft else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, self.closeWhenLeft, !self.hovering else { return }
            self.closeWhenLeft = false
            self.onDone?()
        }
    }

    private func hoverMoved() {
        needsDisplay = true
        switch hovered {
        case .agent(let index):
            let agent = agents[index]
            toolTip = agent.available ? agent.name : [agent.name, agent.reason].compactMap { $0 }.joined(separator: String(localized: "："))
        case .attach: toolTip = content?.folders == true ? String(localized: "添加文件或文件夹") : String(localized: "添加文件")
        case .shield: toolTip = String(localized: "权限")
        case .pill(let index) where pills[index].width - Self.pillPadding * 2 > track.width: toolTip = pills[index].title
        default: toolTip = nil
        }
    }

    /// The arrow over all of it, its parts and the room between them, as over a macOS button
    /// (the user, 2026-11-26).
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }

    /// Each mark, model or permission, the paperclip and the shield as buttons of their own,
    /// made again when the parts change so that they stay the same objects meanwhile.
    override func accessibilityChildren() -> [Any]? { elements }

    private func makeElements() {
        guard let content else { return elements = [] }
        var parts: [(Part, String, Bool)] = agents.enumerated().map { index, agent in (.agent(index), agent.name, agent.id == content.current) }
        parts += pills.indices.map { (.pill($0), pills[$0].title, $0 == picked) }
        parts.append((.attach, content.folders ? String(localized: "添加文件或文件夹") : String(localized: "添加文件"), false))
        parts.append((.shield, String(localized: "权限"), showsModes))
        elements = parts.map { part, label, selected in
            let element = StripElement(label: label, parent: self) { [weak self] in self?.take(part) }
            element.frame = { [weak self] in self?.frame(of: part) ?? .zero }
            element.setAccessibilityValue(selected ? String(localized: "已选") : nil)
            return element
        }
    }

    private func frame(of part: Part) -> CGRect {
        let local: CGRect
        switch part {
        case .agent(let index): local = agentFrame(index)
        case .pill(let index): local = pills.indices.contains(index) ? pillFrame(index).intersection(track) : .zero
        case .attach: local = attachFrame
        case .shield: local = shieldFrame
        }
        guard let window else { return .zero }
        return window.convertToScreen(convert(local, to: nil))
    }

    private var elements: [StripElement] = []

    private func startLink() {
        needsDisplay = true
        guard link == nil, window != nil else { return reveal = 1 }
        let link = displayLink(target: self, selector: #selector(step(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func step(_ link: CADisplayLink) {
        let linear = min(1, (CACurrentMediaTime() - revealStart) / 0.42)
        reveal = CGFloat(1 - pow(1 - linear, 3)) * (1 + CGFloat(max(agents.count + pills.count, 1)) * 0.05)
        needsDisplay = true
        if linear >= 1 || window == nil || isHidden {
            reveal = 10
            link.invalidate()
            self.link = nil
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { close() }
    }
}

private final class StripElement: NSAccessibilityElement {
    private let press: () -> Void
    var frame: () -> CGRect = { .zero }

    init(label: String, parent: NSView, press: @escaping () -> Void) {
        self.press = press
        super.init()
        setAccessibilityElement(true)
        setAccessibilityEnabled(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(label)
        setAccessibilityParent(parent)
    }

    override func accessibilityFrame() -> NSRect { frame() }

    override func accessibilityPerformPress() -> Bool {
        press()
        return true
    }
}
