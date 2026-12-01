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
}
