import AppKit
import OrZenKit

/// The composer's suggestions: while the message is `/` and a name, the agent's commands; while
/// the word before the caret is `@` and a path, the project's files and folders; ↑ and ↓ on an
/// empty field, what you sent before (`PromptRecall`).
extension ComposerView {
    /// While the message is `/` and a name, the agent's commands that match it; while the word
    /// before the caret is `@` and a path, the project's files and folders that match it.
    func updateSuggestions() {
        let text = field.text
        if text.hasPrefix("/"), !text.contains(where: { $0 == " " || $0 == "\n" }), let host, let agentId {
            guard asked != text else { return }
            asked = text
            let cwd = folder
            Task { [weak self] in
                let all = await host.commands(agent: agentId, cwd: cwd)
                guard let self, self.asked == text else { return }
                self.show(SuggestionListView.matches(all, String(text.dropFirst())).map(Suggestion.command))
            }
        } else if let word = field.typedWord, word.text.hasPrefix("@"), !word.text.hasPrefix("@\""), let host,
                  conversation != nil || folder != nil {
            guard asked != word.text else { return }
            asked = word.text
            let conversationId = conversation?.id, cwd = folder
            Task { [weak self] in
                let found = await host.searchFiles(String(word.text.dropFirst()), conversation: conversationId, cwd: cwd)
                guard let self, self.asked == word.text else { return }
                self.show((found ?? []).map(Suggestion.file))
            }
        } else {
            hideSuggestions()
        }
    }


    func show(_ items: [Suggestion]) {
        guard !items.isEmpty else { return hideSuggestions(keepAsked: true) }
        suggestions.show(items)
        onResize?()
    }

    /// `keepAsked`: nothing matched, and the same word need not be asked again.
    func hideSuggestions(keepAsked: Bool = false) {
        if !keepAsked { asked = nil }
        guard !suggestions.isHidden else { return }
        suggestions.hide()
        onResize?()
    }

    /// A command in place of the message; a file's path in place of the word, quoted when it
    /// has spaces, as Claude Code writes it; a folder's with “/” so its contents come next.
    func take(_ item: Suggestion) {
        switch item {
        case .command(let command):
            field.text = "/\(command.name) "
            hideSuggestions()
            updateSend()
        case .file(let file):
            guard let word = field.typedWord, word.text.hasPrefix("@") else { return hideSuggestions() }
            let path = file.path + (file.isFolder ? "/" : "")
            let spaced = path.contains(where: \.isWhitespace)
            field.replace(word.range, with: spaced ? "@\"\(path)\" " : "@\(path)" + (file.isFolder ? "" : " "))
        }
        field.focus()
    }

    func suggestionKey(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.numericPad, .function])
        if suggestions.isHidden, flags.isEmpty, event.keyCode == 126 || event.keyCode == 125 { return recallPrompt(up: event.keyCode == 126) }
        guard !suggestions.isHidden else { return false }
        switch event.keyCode {
        case 126: suggestions.move(-1)
        case 125: suggestions.move(1)
        case 36, 76, 48: if let item = suggestions.current { take(item) }
        case 53: hideSuggestions(keepAsked: true)
        default: return false
        }
        return true
    }

    /// What you sent in this conversation, the newest first, for ↑ and ↓ (`PromptRecall`).
    func recallPrompt(up: Bool) -> Bool {
        guard let model else { return false }
        let prompts = model.items.values.filter { $0.kind == "user" && !$0.text.isEmpty }.sorted { $0.position > $1.position }.map(\.text)
        guard let text = recall.step(up: up, prompts: prompts, text: field.text, atEdge: field.caretOn(firstLine: up)) else { return false }
        field.text = text
        field.moveCaretToEnd()
        textChanged()
        return true
    }
}
