import AppKit
import OrZenKit
import SwiftUI

/// A card's own composer, for a side question and a subagent the Host runs: a box rounded as the
/// main composer, its field and a send button that stops the conversation while it works and
/// nothing is written. What the agent asks (permission, a question) is asked at the top of the
/// box, on the main composer's request card (`RequestPanel`): decided there, or declined or
/// answered in what is written.
@MainActor
final class CardComposer: NSView {
    static var minimum: CGFloat { Theme.composerControl + 12 }

    /// Words to send; `done(taken)` once the Host has them, those not taken back in the field.
    var onSend: ((String, _ done: @escaping @MainActor (Bool) -> Void) -> Void)?
    /// Its height may have changed: the card lays it out again.
    var onChange: (() -> Void)?
    var placeholder = "" { didSet { refresh() } }
    /// Words on their way, not to be sent twice.
    var sending = false { didSet { if sending != oldValue { refresh() } } }
    let field = ComposerField()
    private let send = RoundButton()
    private let app: AppModel
    private let host: HostModel
    /// The conversation written to, once there is one.
    private var conversation: Conversation?
    private var request: ComposerAsk?
    private var requestHost: NSHostingController<RequestPanel>?
    private var asking: ComposerAsk? { request.flatMap { $0.isSent ? nil : $0 } }

    init(app: AppModel, host: HostModel) {
        self.app = app
        self.host = host
        super.init(frame: .zero)
        wantsLayer = true
        field.onSubmit = { [weak self] in self?.submit() }
        field.onChange = { [weak self] in
            self?.refresh()
            self?.onChange?()
        }
        send.symbol = "arrow.up"
        send.label = String(localized: "发送")
        send.action = { [weak self] in self?.sendOrStop() }
        addSubview(field)
        addSubview(send)
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        needsLayout = true
        onChange?()
    }

    override var isFlipped: Bool { true }

    var text: String {
        get { field.text }
        set {
            field.text = newValue
            refresh()
            onChange?()
        }
    }

    private var written: String { field.text.trimmingCharacters(in: .whitespacesAndNewlines) }

    func focus() {
        // Once the card has put it on screen.
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            window.makeFirstResponder(self.field.documentView)
        }
    }

    /// Follows the conversation written to: its requests, whether it works.
    func follow(_ conversation: Conversation?) {
        self.conversation = conversation
        let waiting = conversation.map { host.open($0.id).waitingRequests } ?? []
        if waiting.first?.id != request?.itemId {
            showRequest(waiting.first)
        } else if let item = waiting.first, request?.update(item, conversation: conversation, host: host) == true {
            requestHost?.rootView = panel(counter: nil)
        }
        let counter = waiting.count > 1 ? "1 / \(waiting.count)" : nil
        if let requestHost, requestHost.rootView.counter != counter { requestHost.rootView = panel(counter: counter) }
        requestHost?.view.isHidden = asking == nil
        refresh()
        onChange?()
    }

    private func refresh() {
        let reachable = host.isConnected
        let running = conversation.map { $0.status != .idle } ?? false
        let hasText = !written.isEmpty
        field.placeholder = asking?.takesWords == true ? asking?.placeholder ?? "" : placeholder
        if running && !hasText && asking == nil {
            send.symbol = StepSymbols.stop
            send.symbolSize = 10
            send.solid = reachable
            send.label = String(localized: "停止")
        } else {
            send.symbol = "arrow.up"
            send.symbolSize = 13
            send.solid = hasText && reachable && !sending
            send.label = String(localized: "发送")
        }
        send.isEnabled = reachable
        needsLayout = true
    }

    // MARK: Sending

    private func sendOrStop() {
        if written.isEmpty, asking == nil, let conversation, conversation.status != .idle {
            host.interrupt(conversation.id)
        } else {
            submit()
        }
    }

    private func submit() {
        // A question asked by the agent goes on to its next with what is chosen or written.
        if let questions = asking?.questions, questions.canGoOn(writing: field.text) { return questions.goOn() }
        let text = written
        guard !text.isEmpty, !sending, host.isConnected else { return }
        // Written while the agent asks permission: declined, with the words for it.
        if let conversation, let waiting = host.open(conversation.id).pendingRequest, asking?.takesWords == true {
            request?.sent = true
            self.text = ""
            let host = host
            Task { [weak self] in
                do { try await host.respond(to: waiting.id, ["decision": "deny", "message": .string(text)]) } catch {
                    self?.request?.sent = false
                    self?.app.lastError = error.localizedDescription
                }
                self?.refresh()
            }
            return
        }
        self.text = ""
        onSend?(text) { [weak self] taken in
            guard let self else { return }
            // What was sent comes back, to be sent again.
            if !taken, field.text.isEmpty { self.text = text }
            refresh()
        }
    }

    // MARK: The agent's requests

    private func showRequest(_ waiting: Item?) {
        requestHost?.view.removeFromSuperview()
        requestHost = nil
        request = nil
        guard let waiting else { return }
        let ask = ComposerAsk.of(waiting, conversation: conversation, host: host) { [weak self] answer in self?.respond(answer) }
        if let questions = ask.questions {
            questions.typed = { [weak self] in self?.field.text ?? "" }
            questions.write = { [weak self] text in
                guard let self else { return }
                self.text = text
                focus()
            }
        }
        request = ask
        let hosting = NSHostingController(rootView: panel(counter: nil))
        hosting.sizingOptions = []
        addSubview(hosting.view)
        requestHost = hosting
    }

    private func panel(counter: String?) -> RequestPanel {
        RequestPanel(ask: request!, counter: counter, host: host) { [weak self] choice, answer in
            guard let self, let asking = self.asking, let decision = asking.decision else { return }
            if let mode = choice.mode, let agent = decision.agent { PlanApproval.remember(mode, agent: agent) }
            asking.sent = true
            self.respond(answer)
        }
    }

    private func respond(_ answer: JSONValue) {
        guard let ask = request else { return }
        let host = host
        refresh()
        Task { [weak self] in
            do {
                try await host.respond(to: ask.itemId, answer)
            } catch {
                ask.sent = false
                ask.questions?.sent = false
                self?.app.lastError = error.localizedDescription
            }
            self?.refresh()
        }
    }

    // MARK: Layout

    /// The request card's height at the box's width; nothing while none is asked.
    private func requestHeight(width: CGFloat) -> CGFloat {
        guard asking != nil, let requestHost, width > 0 else { return 0 }
        return ceil(requestHost.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height) + 4
    }

    /// Its height at a width: the request over the field, the field as high as what is written.
    func height(width: CGFloat) -> CGFloat {
        requestHeight(width: width) + max(Self.minimum, min(field.height, 160) + 14)
    }

    override func layout() {
        super.layout()
        let lead = requestHeight(width: bounds.width)
        let fieldHeight = min(field.height, 160)
        let control = Theme.composerControl
        requestHost?.view.frame = CGRect(x: 0, y: 0, width: bounds.width, height: lead)
        let sendY = fieldHeight <= ComposerField.line
            ? lead + floor((bounds.height - lead - control) / 2)
            : bounds.height - 6 - control
        send.frame = CGRect(x: bounds.width - 6 - control, y: sendY, width: control, height: control)
        field.frame = CGRect(x: 14, y: lead + floor((bounds.height - lead - fieldHeight) / 2), width: max(0, send.frame.minX - 6 - 14), height: fieldHeight)
        needsDisplay = true
    }

    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {
        layer?.cornerRadius = min(20, bounds.height / 2)
        layer?.cornerCurve = .continuous
        layer?.backgroundColor = Theme.bubble.cgColor
    }
}
