import AppKit
import OrZenKit
import SwiftUI

@MainActor
final class CardComposer: NSView {
    static var minimum: CGFloat { Theme.composerControl + 12 }

    var onSend: ((String, _ done: @escaping @MainActor (Bool) -> Void) -> Void)?
    var onChange: (() -> Void)?
    var placeholder = "" { didSet { refresh() } }
    var sending = false { didSet { if sending != oldValue { refresh() } } }
    let field = ComposerField()
    private let quoteTray = QuoteTray()
    private let editBanner = EditBanner()
    private let tray = AttachmentTray()
    /// The files of the message being edited; a message written here has none of its own.
    private var attachments: [PendingAttachment] = []
    /// What was written before the edit, back once it is sent or cancelled.
    private var beforeEdit: (text: String, quotes: [QuoteDraft])?
    private var startingOver = false { didSet { refresh() } }
    private var quotesWidth: CGFloat = 0
    private let send = RoundButton()
    private let app: AppModel
    private let host: HostModel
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
        quoteTray.notes = false
        quoteTray.onChange = { [weak self] _ in self?.quotesChanged() }
        editBanner.isHidden = true
        editBanner.onCancel = { [weak self] in self?.app.editing = nil }
        tray.onRemove = { [weak self] index in self?.removeAttachment(at: index) }
        tray.onOpen = { [weak self] index in self?.openAttachment(at: index) }
        tray.onResize = { [weak self] in
            self?.needsLayout = true
            self?.onChange?()
        }
        addSubview(editBanner)
        addSubview(tray)
        addSubview(quoteTray)
        addSubview(field)
        addSubview(send)
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        quoteTray.refreshFont(width: bounds.width - 16)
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

    var quotes: [QuoteDraft] {
        get { quoteTray.quotes }
        set {
            quoteTray.show(newValue, width: bounds.width - 16)
            quotesChanged()
        }
    }

    func quote(_ passage: String) {
        let text = QuoteDraft.plain(passage)
        guard !text.isEmpty else { return }
        quotes.append(QuoteDraft(text: text))
    }

    private func quotesChanged() {
        quotesWidth = 0
        refresh()
        onChange?()
    }

    private var written: String { field.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasContent: Bool { !written.isEmpty || !quotes.isEmpty || !attachments.isEmpty }

    func focus() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            window.makeFirstResponder(self.field.documentView)
        }
    }

    func follow(_ conversation: Conversation?) {
        self.conversation = conversation
        followEditing()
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
        let hasText = hasContent
        field.placeholder = asking?.takesWords == true ? asking?.placeholder ?? "" : placeholder
        if running && !hasText && asking == nil {
            send.symbol = StepSymbols.stop
            send.symbolSize = 10
            send.solid = reachable
            send.label = String(localized: "停止")
        } else {
            send.symbol = "arrow.up"
            send.symbolSize = 13
            send.solid = hasText && reachable && !sending && !startingOver
            send.label = String(localized: "发送")
        }
        send.isEnabled = reachable
        needsLayout = true
    }

    private func sendOrStop() {
        if !hasContent, asking == nil, let conversation, conversation.status != .idle {
            host.interrupt(conversation.id)
        } else {
            submit()
        }
    }

    // MARK: Editing a message sent before

    private func followEditing() {
        let target = app.editing.flatMap { $0.conversationId == conversation?.id && $0.host == host.id ? $0 : nil }
        guard target != editBanner.target else { return }
        if let target {
            edit(target, text: target.text, files: PendingAttachment.tiles(target.attachments, host: host) { [weak self] in self?.attachmentsChanged() })
            focus()
        } else {
            editBanner.target = nil
            editBanner.isHidden = true
            attachments = []
            attachmentsChanged()
            text = beforeEdit?.text ?? ""
            quotes = beforeEdit?.quotes ?? []
            beforeEdit = nil
        }
    }

    private func edit(_ target: MessageTarget, text: String, quotes: [QuoteDraft] = [], files: [PendingAttachment]) {
        if beforeEdit == nil { beforeEdit = (self.text, self.quotes) }
        editBanner.target = target
        editBanner.isHidden = false
        attachments = files
        attachmentsChanged()
        self.text = text
        self.quotes = quotes
    }

    /// As it is written now, to the composer the conversation opens under.
    func handOverEdit() {
        guard var target = editBanner.target else { return }
        target.text = QuoteDraft.message(quotes, text: text)
        target.attachments = attachments.compactMap(\.ref)
        app.editing = target
    }

    /// Once it goes to the Host the banner goes and what was written before is back. Should the
    /// Host not manage it, the edit comes back as it was written, to send again or cancel.
    private func startOver(_ target: MessageTarget) {
        guard hasContent, !sending, !startingOver, host.isConnected else { return }
        var edited: (text: String, quotes: [QuoteDraft], files: [PendingAttachment])?
        startingOver = true
        let message = EditedMessage(text: QuoteDraft.message(quotes, text: written), attachments: attachments.compactMap(\.ref))
        MessageMenu.startOver(app: app, host: host, target: target, text: message.text, attachments: message.attachments.map(\.id), edited: message,
                              in: window, going: { [weak self] in
            guard let self, app.editing == target else { return }
            edited = (text, quotes, attachments)
            app.editing = nil
            followEditing()
        }, went: { [weak self] went in
            guard let self else { return }
            startingOver = false
            guard !went, let edited, app.editing == nil else { return }
            app.editing = target
            edit(target, text: edited.text, quotes: edited.quotes, files: edited.files)
        })
    }

    private func removeAttachment(at index: Int) {
        guard attachments.indices.contains(index) else { return }
        attachments.remove(at: index)
        attachmentsChanged()
    }

    private func openAttachment(at index: Int) {
        tray.showFile(at: index, of: { [weak self] in self?.attachments ?? [] }, context: MediaContext(host: host, conversationId: conversation?.id)) { [weak self] at in
            self?.removeAttachment(at: at)
        }
    }

    private func attachmentsChanged() {
        tray.show(attachments)
        refresh()
        onChange?()
    }

    private func submit() {
        if let target = editBanner.target { return startOver(target) }
        if let questions = asking?.questions, questions.canGoOn(writing: field.text) { return questions.goOn() }
        let typed = written, given = quotes
        let text = QuoteDraft.message(given, text: typed)
        guard !text.isEmpty, !sending, host.isConnected else { return }
        if let conversation, let waiting = host.open(conversation.id).pendingRequest, asking?.takesWords == true {
            request?.sent = true
            self.text = ""
            quotes = []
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
        quotes = []
        onSend?(text) { [weak self] taken in
            guard let self else { return }
            if !taken, field.text.isEmpty, quotes.isEmpty {
                self.text = typed
                quotes = given
            }
            refresh()
        }
    }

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

    private func requestHeight(width: CGFloat) -> CGFloat {
        guard asking != nil, let requestHost, width > 0 else { return 0 }
        return ceil(requestHost.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height) + 4
    }

    private func quotesHeight(width: CGFloat) -> CGFloat {
        guard !quotes.isEmpty else { return 0 }
        if quotesWidth != width {
            quotesWidth = width
            quoteTray.measure(width: width - 16)
        }
        return 8 + quoteTray.height
    }

    private var editHeight: CGFloat { editBanner.isHidden ? 0 : EditBanner.height }
    private var filesHeight: CGFloat { attachments.isEmpty ? 0 : tray.height + 8 }

    func height(width: CGFloat) -> CGFloat {
        requestHeight(width: width) + editHeight + filesHeight + quotesHeight(width: width) + max(Self.minimum, min(field.height, 160) + 14)
    }

    override func layout() {
        super.layout()
        let asked = requestHeight(width: bounds.width)
        let quotesTop = asked + editHeight + filesHeight
        let lead = quotesTop + quotesHeight(width: bounds.width)
        editBanner.frame = CGRect(x: 0, y: asked, width: bounds.width, height: EditBanner.height)
        tray.isHidden = attachments.isEmpty
        tray.frame = CGRect(x: 8, y: asked + editHeight + 8, width: bounds.width - 16, height: tray.height)
        quoteTray.isHidden = quotes.isEmpty
        quoteTray.frame = CGRect(x: 8, y: quotesTop + 8, width: bounds.width - 16, height: quoteTray.height)
        let fieldHeight = min(field.height, 160)
        let control = Theme.composerControl
        requestHost?.view.frame = CGRect(x: 0, y: 0, width: bounds.width, height: asked)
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
