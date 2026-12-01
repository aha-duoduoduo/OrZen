import Foundation

/// A link in an answer to a file on the conversation's machine.
enum FileLink {
    /// Its path and line: `path:12`, `path:12:5` (a column after the line, as Codex writes them),
    /// `path#L12` or `path#L12C5`, `file://` and escapes taken off.
    static func place(of link: String) -> (path: String, line: Int?) {
        var path = link.hasPrefix("file://") ? String(link.dropFirst(7)) : link
        path = path.removingPercentEncoding ?? path
        if let hash = path.range(of: "#L") {
            let line = Int(path[hash.upperBound...].prefix { $0.isNumber })
            return (String(path[..<hash.lowerBound]), line)
        }
        if let match = path.wholeMatch(of: /(.+?):(\d+)(?::\d+)?/) {
            return (String(match.1), Int(match.2))
        }
        return (path, nil)
    }
}
