import AppKit

/// Voice input on the Mac's composer: the left button held still on the text listens until it
/// lets go, a click and a drag still placing the caret and selecting. The words go into the field
/// as they come, in place of what is selected; the wave goes around the box while it listens;
/// once final they are sent when the settings say so. Esc while it listens drops them, and what
/// was selected comes back.
@MainActor
final class ComposerVoice: NSObject {
    private weak var composer: ComposerView?
    private let dictation: VoiceDictation
    private let waveView = WaveView()
    private let notice = NoticeLabel()
    private var link: CADisplayLink?
    /// Where the words are in the field's text while they come.
    private var spoken: NSRange?
    /// What the words took the place of, back if they are dropped.
    private var replaced = ""
    /// The draft, edit target and machine the words are for: switched away meanwhile, the
    /// words go back into that draft (or parked edit, or drop if an edit closed), and nothing is sent.
    private var heldDraft: String?
    private var heldTarget: MessageTarget?
    private var heldHost: String?
    /// Switched away from the conversation, machine or edit target before the final words arrived:
    /// even returning before they come must not auto-send them.
    private var left = false
    /// Esc, watched for while it listens or finishes.
    private var escape: Any?
    /// The wave goes once the last ring is out.
    private var hideWave: DispatchWorkItem?
    /// Whether `notice` is currently displaying a persistent status (e.g. model download).
    private var showingStatus = false

    init(composer: ComposerView) {
        self.composer = composer
        dictation = VoiceDictation()
        super.init()
        composer.field.onHold = { [weak self] hold in self?.held(hold) ?? false }
        waveView.isHidden = true
        composer.addSubview(waveView, positioned: .below, relativeTo: composer.surface)
        notice.alphaValue = 0
        composer.addSubview(notice)
        dictation.onWords = { [weak self] words, final in self?.put(words, final: final) }
        dictation.onLevel = { [weak self] level in self?.waveView.wave.set(level: level) }
        dictation.onPhase = { [weak self] phase in self?.follow(phase) }
        dictation.onStatus = { [weak self] status in self?.showStatus(status) }
        dictation.onFailure = { [weak self] reason in self?.show(reason) }
    }

    // MARK: Holding

    private func held(_ hold: ComposerTextView.Hold) -> Bool {
        guard let composer else { return false }
        switch hold {
        case .pressed:
            // Connecting while the button is down saves the wait for the first words.
            if composer.bar == nil { dictation.prewarm() }
            return true
        case .held:
            guard composer.bar == nil, dictation.phase == .idle else { return false }
            let field = composer.field
            // Words still in the field only under a message flying out of it are already sent, not
            // a draft: clear them before speaking so they do not stay glued ahead of what is said.
            if let flying = composer.flying, field.text == flying {
                composer.flying = nil
                field.text = ""
                composer.needsLayout = true
                composer.reportHeight()
            }
            let range = field.hasFocus ? field.selection : NSRange(location: (field.text as NSString).length, length: 0)
            spoken = range
            replaced = (field.text as NSString).substring(with: range)
            heldDraft = composer.draftKey
            heldTarget = composer.editBanner.target
            heldHost = composer.host?.id
            left = false
            guard dictation.begin() else {
                spoken = nil
                return false
            }
            return true
        case .released:
            dictation.end()
            return true
        }
    }

    /// The composer moved to another conversation, machine or edit target while dictation was
    /// in flight.
    func leftTarget() {
        if spoken != nil { left = true }
    }

    /// Text prepended ahead of the active field (e.g. an unsent message coming back) shifts the
    /// range this hold is replacing.
    func prepended(_ length: Int, in draft: String) {
        guard length > 0, heldDraft == draft, let range = spoken else { return }
        spoken = NSRange(location: range.location + length, length: range.length)
    }

    /// Esc: the microphone closes and the field is as it was.
    private func cancel() {
        dictation.cancel()
        guard let composer, let range = spoken else { return }
        spoken = nil
        guard composer.draftKey == heldDraft, composer.editBanner.target == heldTarget else {
            writeBackAway(replaced, at: range)
            return
        }
        let clamped = Self.clamped(range, in: composer.field.text)
        if (composer.field.text as NSString).substring(with: clamped) != replaced {
            composer.field.replaceQuietly(clamped, with: replaced)
        }
    }

    private func watchEscape(_ on: Bool) {
        if on, escape == nil {
            escape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard event.keyCode == 53, let self, self.dictation.phase != .idle else { return event }
                self.cancel()
                return nil
            }
        } else if !on, let escape {
            NSEvent.removeMonitor(escape)
            self.escape = nil
        }
    }

    // MARK: The words

    private func put(_ words: String, final: Bool) {
        guard let composer, let held = spoken else { return }
        let heard = !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        guard composer.draftKey == heldDraft, composer.editBanner.target == heldTarget else {
            if final {
                spoken = nil
                writeBackAway(heard ? words : replaced, at: held)
            }
            return
        }
        let field = composer.field
        // Typed into meanwhile: the words stay inside the text.
        let range = Self.clamped(held, in: field.text)
        guard final else {
            field.replaceQuietly(range, with: words)
            spoken = NSRange(location: range.location, length: (words as NSString).length)
            return
        }
        spoken = nil
        // What was selected is back under the final words, so one undo brings it back; nothing
        // heard leaves it as it was.
        let current = (field.text as NSString).substring(with: range)
        if current != replaced { field.replaceQuietly(range, with: replaced) }
        guard heard else { return }
        field.replace(NSRange(location: range.location, length: (replaced as NSString).length), with: words)
        field.focus()
        if VoicePreferences.sends, !dictation.cut, !left, composer.host?.id == heldHost { composer.submit() }
    }

    /// The words, or what they took the place of, into the draft or parked edit they were for,
    /// which the field no longer shows.
    private func writeBackAway(_ words: String, at range: NSRange) {
        guard let composer else { return }
        if let target = heldTarget {
            guard composer.app.editing == target, var parked = composer.editLeft, parked.target == target else { return }
            parked.text = (parked.text as NSString).replacingCharacters(in: Self.clamped(range, in: parked.text), with: words)
            composer.editLeft = parked
            return
        }
        writeBack(words, at: range)
    }

    /// The words, or what they took the place of, into the draft they were for, which the field
    /// no longer shows.
    private func writeBack(_ words: String, at range: NSRange) {
        guard let composer, let key = heldDraft else { return }
        let stored = DraftStore.shared.draft(key)
        let text = composer.drafts[key] ?? stored?.text ?? ""
        let next = (text as NSString).replacingCharacters(in: Self.clamped(range, in: text), with: words)
        if key != composer.draftKey { composer.drafts[key] = next }
        let attachments = composer.draftAttachments[key]?.compactMap(\.ref) ?? stored?.attachments ?? []
        let pasted = composer.draftAttachments[key]?.compactMap(\.pasted) ?? stored?.pasted ?? []
        DraftStore.shared.set(key, text: next, attachments: attachments, pasted: pasted, on: nil)
    }

    private static func clamped(_ range: NSRange, in text: String) -> NSRange {
        let length = (text as NSString).length
        let location = min(range.location, length)
        return NSRange(location: location, length: min(range.length, length - location))
    }

    // MARK: The wave

    private func follow(_ phase: VoiceDictation.Phase) {
        switch phase {
        case .listening:
            watchEscape(true)
            hideWave?.cancel()
            waveView.wave.color = Self.color(for: composer)
            waveView.isHidden = false
            waveView.wave.set(listening: true)
            startLink()
        case .finishing, .idle:
            watchEscape(phase == .finishing)
            waveView.wave.set(listening: false)
            let hide = DispatchWorkItem { [weak self] in
                guard let self, self.dictation.phase != .listening else { return }
                self.link?.invalidate()
                self.link = nil
                self.waveView.isHidden = true
            }
            hideWave?.cancel()
            hideWave = hide
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.3, execute: hide)
        }
    }

    private func startLink() {
        guard link == nil, let composer else { return }
        let link = composer.displayLink(target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func frame(_ link: CADisplayLink) {
        // The window gone with its composer: nothing left to draw.
        guard let composer else {
            link.invalidate()
            self.link = nil
            return
        }
        // Room around the box for the rings, wherever the box has grown to.
        let glass = composer.surface.frame
        waveView.frame = glass.insetBy(dx: -32, dy: -32)
        let rect = waveView.convert(glass, from: composer)
        waveView.wave.frame = waveView.bounds
        waveView.wave.step(rect: rect, radius: composer.surface.radius, now: link.timestamp)
    }

    private static func color(for view: NSView?) -> CGColor {
        var color = CGColor(gray: 1, alpha: 1)
        (view?.effectiveAppearance ?? NSApp.effectiveAppearance).performAsCurrentDrawingAppearance { color = Theme.t1.cgColor }
        return color
    }

    // MARK: Failures & Status

    private func showStatus(_ text: String?) {
        guard let composer else { return }
        guard let text, !text.isEmpty else {
            guard showingStatus else { return }
            showingStatus = false
            NSAnimationContext.runAnimationGroup { $0.duration = 0.25; notice.animator().alphaValue = 0 }
            return
        }
        showingStatus = true
        placeNotice(text, in: composer)
        notice.animator().alphaValue = 1
    }

    private func show(_ reason: String) {
        guard let composer else { return }
        showingStatus = false
        placeNotice(reason, in: composer)
        notice.animator().alphaValue = 1
        let shown = reason
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
            guard let self, !self.showingStatus, self.notice.stringValue == shown else { return }
            NSAnimationContext.runAnimationGroup { $0.duration = 0.3; self.notice.animator().alphaValue = 0 }
        }
    }

    private func placeNotice(_ text: String, in composer: ComposerView) {
        notice.stringValue = text
        let size = notice.fittingTextSize
        let width = min(size.width + 24, composer.bounds.width)
        notice.frame = CGRect(x: composer.surface.frame.minX, y: composer.surface.frame.minY - size.height - 22, width: width, height: size.height + 12)
    }
}

/// Holds the wave under the glass; it takes no clicks.
private final class WaveView: NSView {
    let wave = VoiceWaveLayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(wave)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Why voice input did not work, for a moment above the composer, on glass.
private final class NoticeLabel: NSGlassEffectView {
    private let label = NSTextField(labelWithString: "")

    init() {
        super.init(frame: .zero)
        cornerRadius = 12
        label.font = .systemFont(ofSize: Theme.metaSize)
        label.textColor = Theme.t2
        label.alignment = .center
        label.lineBreakMode = .byTruncatingTail
        contentView = label
    }
    required init?(coder: NSCoder) { fatalError() }

    var stringValue: String {
        get { label.stringValue }
        set { label.stringValue = newValue }
    }

    var fittingTextSize: NSSize { label.fittingSize }

    override func layout() {
        super.layout()
        let height = label.fittingSize.height
        label.frame = CGRect(x: 12, y: (bounds.height - height) / 2, width: bounds.width - 24, height: height)
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
