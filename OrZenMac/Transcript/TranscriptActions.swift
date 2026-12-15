import AppKit

/// What text in a window does with a link or a chosen passage: the window's own, reached from the
/// text through its window, so text in another window answers to that one.
@MainActor
protocol TranscriptActions: AnyObject {
    /// A file on the machine opens on a card, at the line the link names; a web page, and a file
    /// the card cannot reach, outside.
    func openLink(_ link: String)
    /// What shows a link on the right panel, for its menu; nil for a link the panel cannot show.
    func previewLink(_ link: String) -> (() -> Void)?
    /// Into the composer as a quote.
    func quote(_ passage: String)
    /// Asked about on the side.
    func askAside(_ passage: String)
    /// Into Chinese, shown beside the text it came from; nil while no machine translates.
    var translate: ((_ passage: String, _ beside: NSView?) -> Void)? { get }
}

extension NSView {
    /// The actions of the window this view is in.
    var transcriptActions: TranscriptActions? { window?.windowController as? TranscriptActions }

    /// What a transcript's menu offers before the system's own: a link under the pointer previewed
    /// on the right, the chosen words quoted in the composer, put into Chinese or asked about on the
    /// side, the whole answer copied as written.
    func passageItems(link: String?, passage: String?, answer: String?) -> [NSMenuItem] {
        var items: [NSMenuItem] = []
        if let link, let preview = transcriptActions?.previewLink(link) {
            items.append(ActionItem(String(localized: "在右侧预览")) { preview() })
        }
        if let passage, let actions = transcriptActions {
            let selection = transcriptController?.selection
            func whole(_ then: @escaping (String) -> Void) { if let selection { selection.whole(passage, then: then) } else { then(passage) } }
            items.append(ActionItem(String(localized: "引用")) { whole { actions.quote($0) } })
            if let translate = actions.translate { items.append(ActionItem(String(localized: "翻译")) { [weak self] in whole { translate($0, self) } }) }
            items.append(ActionItem(String(localized: "引用并旁问")) { whole { actions.askAside($0) } })
        }
        if let answer, !answer.isEmpty {
            items.append(ActionItem(String(localized: "拷贝整条回答")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(answer, forType: .string)
            })
        }
        return items
    }
}
