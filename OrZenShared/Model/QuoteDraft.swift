import Foundation

/// A passage quoted into the composer, with what the person says of it: each quote has its own
/// note. Sent, the message reads each quote (as Markdown's `>` lines, which your bubble shows
/// beside a bar) with its note under it, then what was written below them all.
struct QuoteDraft: Identifiable, Equatable {
    let id = UUID()
    var text: String
    var note = ""

    /// Chosen words as they are quoted: without the marks a list's lines start with in the
    /// transcript's text (a bullet or a number, then a tab).
    static func plain(_ passage: String) -> String {
        passage.withoutRoomMark.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacing(/^\s*(?:[•◦▪‣·]|\d+[.)])\t/, with: "") }
            .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The message the quotes and the text make.
    static func message(_ quotes: [QuoteDraft], text: String) -> String {
        let parts = quotes.map { quote -> String in
            let quoted = quote.text.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "\n", omittingEmptySubsequences: false).map { "> " + $0 }.joined(separator: "\n")
            let note = quote.note.trimmingCharacters(in: .whitespacesAndNewlines)
            return note.isEmpty ? quoted : quoted + "\n" + note
        }
        return (parts + [text.trimmingCharacters(in: .whitespacesAndNewlines)]).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
}

extension String {
    /// Words copied from the transcript without the empty mark a translate button sits on.
    var withoutRoomMark: String {
        replacingOccurrences(of: TextStyles.roomMark, with: "").replacingOccurrences(of: "\u{FFFC}", with: "")
    }
}
