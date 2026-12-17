import Foundation

struct QuoteDraft: Identifiable, Equatable {
    let id = UUID()
    var text: String
    var note = ""

    static func plain(_ passage: String) -> String {
        passage.withoutRoomMark.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacing(/^\s*(?:[•◦▪‣·]|\d+[.)])\t/, with: "") }
            .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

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
    var withoutRoomMark: String {
        replacingOccurrences(of: TextStyles.roomMark, with: "").replacingOccurrences(of: "\u{FFFC}", with: "")
    }
}
