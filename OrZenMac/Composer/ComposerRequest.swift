import AppKit
import OrZenKit
import SwiftUI

/// The request at the top of the composer (`RequestPanel`): questions answered by a choice, its
/// number typed into an empty composer, or in what is written, Return or send going on to the next
/// or answering; a permission or plan decided by a choice, or declined in what is written, send
/// then replying; an extension's request decided by one of its buttons, what is written going to
/// the conversation as ever.
extension ComposerView {
    /// The request asked now, until its answer is on its way.
    var asking: ComposerAsk? { ask.flatMap { $0.isSent ? nil : $0 } }

    /// What is written answers the request: it takes words, and no edit or files claim them.
    var answersRequest: Bool { asking?.takesWords == true && editBanner.target == nil && attachments.isEmpty }

    /// The requests waiting in the conversation, then the machine's own (`WaitingAsk`), the first
    /// asked here: another takes the
    /// panel's place, none takes it away; another question of the same set, other choices, or
    /// another count of those waiting, moves the box or redraws the panel.
    func followRequest() {
        let waiting = WaitingAsk.all(app: app, host: host, model: model)
        var changed = false
        if waiting.first?.item.id != ask?.itemId {
            show(waiting.first)
        } else if let first = waiting.first {
            changed = ask?.update(first.item, conversation: first.machine ? nil : conversation, host: first.host) ?? false
        }
        let counter = waiting.count > 1 ? "1 / \(waiting.count)" : nil
        if let askHost, askHost.rootView.counter != counter { askHost.rootView = panel(counter: counter) }
        let shown = asking.map { (item: $0.itemId, step: $0.questions?.step ?? 0) }
        if changed || shown?.item != askShown?.item || shown?.step != askShown?.step {
            askShown = shown
            morphNext = true
            needsLayout = true
            reportHeight()
        }
    }

    private func show(_ waiting: WaitingAsk?) {
        askHost?.view.removeFromSuperview()
        askHost = nil
        ask = nil
        guard let waiting else { return }
        let ask = ComposerAsk.of(waiting.item, conversation: waiting.machine ? nil : conversation, host: waiting.host, machine: waiting.machine, app: app)
        if let questions = ask.questions {
            questions.typed = { [weak self] in self?.field.text ?? "" }
            questions.write = { [weak self] text in
                guard let self else { return }
                field.text = text
                textChanged()
                field.focus()
            }
        }
        self.ask = ask
        let hosting = NSHostingController(rootView: panel(counter: nil))
        hosting.sizingOptions = []
        hosting.view.alphaValue = 0
        box.addSubview(hosting.view, positioned: .below, relativeTo: queue)
        askHost = hosting
    }

    private func panel(counter: String?) -> RequestPanel {
        let ask = ask!, app = app
        return RequestPanel(ask: ask, counter: counter, host: ask.host) { choice, answer in ask.decide(choice, answer, app: app) }
    }

    /// A choice's number typed into the empty composer while a question waits chooses it.
    func requestKey(_ event: NSEvent) -> Bool {
        guard answersRequest, field.text.isEmpty, let questions = asking?.questions,
              event.modifierFlags.intersection([.command, .option, .control]).isEmpty,
              let number = Int(event.charactersIgnoringModifiers ?? ""), questions.current.options.indices.contains(number - 1) else { return false }
        questions.choose(questions.current.options[number - 1].label)
        return true
    }

    /// The panel's height at the composer's width, with room under its last choice; nothing
    /// while no request is asked.
    func requestHeight(width: CGFloat) -> CGFloat {
        guard asking != nil, let askHost, width > 0 else { return 0 }
        return ceil(askHost.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height) + 4
    }
}
