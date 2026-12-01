import Foundation

/// A file a turn changed, as a link in the list of its files: opens its changes on the right panel.
enum DiffLink {
    static let prefix = "orzen-diff:"

    static func make(turn: String, path: String) -> String {
        prefix + turn + "/" + (path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path)
    }

    static func parse(_ link: String) -> (turn: String, path: String)? {
        guard link.hasPrefix(prefix) else { return nil }
        let rest = link.dropFirst(prefix.count)
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        let path = String(rest[rest.index(after: slash)...])
        return (String(rest[..<slash]), path.removingPercentEncoding ?? path)
    }
}

/// A quote in your message, as a link back to the words it quotes.
enum QuoteLink {
    static let prefix = "orzen-quote:"

    static func make(_ words: String) -> String {
        prefix + (words.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? words)
    }

    static func parse(_ link: String) -> String? {
        guard link.hasPrefix(prefix) else { return nil }
        let rest = String(link.dropFirst(prefix.count))
        return rest.removingPercentEncoding ?? rest
    }
}
