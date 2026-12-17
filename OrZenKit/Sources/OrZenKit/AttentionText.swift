import Foundation

enum AttentionText {
    /// `cut`: the text was cut short before it came, so marks opened near its end were never closed.
    static func plain(_ markdown: String, cut: Bool = false) -> String {
        let lines = markdown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        var kept: [String] = []
        var fence: String?
        for (index, line) in lines.enumerated() {
            let mark = Self.fence.groups(line)
            if let open = fence {
                if let mark, mark[1].hasPrefix(open), mark[2].allSatisfy(\.isWhitespace) { fence = nil } else { kept.append(line.trimmingCharacters(in: .whitespaces)) }
                continue
            }
            if let mark, !mark[2].contains("`") {
                fence = mark[1]
                continue
            }
            if tableRule.matches(line) || rule.matches(line) { continue }
            let inTable = tableRow.matches(line) || line.contains("|") && tableAround(lines, index)
            kept.append(plainLine(line, inTable: inTable, cut: cut && index == lines.count - 1))
        }
        return kept.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    private static func tableAround(_ lines: [String], _ index: Int) -> Bool {
        if index + 1 < lines.count, tableRule.matches(lines[index + 1]) { return true }
        return lines[..<index].reversed().prefix { $0.contains("|") }.contains { tableRule.matches($0) }
    }

    private static func plainLine(_ line: String, inTable: Bool, cut: Bool) -> String {
        var aside: [String] = []
        func keep(_ text: String) -> String {
            aside.append(text)
            return "\0\(aside.count - 1)\0"
        }

        var text = line.trimmingCharacters(in: .whitespaces)
        for mark in [quote, bullet] { text = mark.replace(text) { _ in "" } }
        text = heading.replace(text) { $0[1] }
        text = code.replace(text) { keep($0[2].trimmingCharacters(in: .whitespaces)) }
        text = escaped.replace(text) { keep($0[1]) }
        text = image.replace(text) { _ in "" }
        if cut {
            text = cutImage.replace(text) { _ in "" }
            text = cutLink.replace(text) { $0[1] }
        }
        text = link.replace(text) { $0[1] }
        text = bareLink.replace(text) { $0[1] }
        text = lineBreak.replace(text) { _ in " " }
        text = address.replace(text) { keep($0[0]) }
        text = pathPattern.replace(text) { keep($0[0]) }
        if inTable {
            text = text.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " · ")
        }

        text = bold.replace(text) { $0[1] }
        text = underscored.replace(text) { name.matches($0[1]) ? $0[0] : $0[1] }
        text = struck.replace(text) { $0[1] }
        text = italic.replace(text) { letter.matches($0[1]) && letter.matches($0[3]) ? $0[0] : $0[2] }
        text = underscoredItalic.replace(text) { $0[1] }
        if cut {
            text = cutClosing.replace(text) { _ in "" }
            text = cutOpening.replace(text) { _ in "" }
        }
        for _ in 0..<2 { text = putAside.replace(text) { aside[Int($0[1]) ?? 0] } }
        return spaces.replace(text) { _ in " " }.trimmingCharacters(in: .whitespaces)
    }

    private static let fence = Pattern(#"^[\s>]*(`{3,}|~{3,})(.*)$"#)
    private static let tableRule = Pattern(#"^[\s>]*(?=.*\|)(?=.*-)[|:\s-]+$"#)
    private static let tableRow = Pattern(#"^\s*\|.*\|"#)
    private static let rule = Pattern(#"^\s*(?:([-*_])(?:\s*\1){2,}|={2,})\s*$"#)

    private static let quote = Pattern(#"^(?:>\s?)+"#)
    private static let bullet = Pattern(#"^\s*[-*+](?:\s+|$)"#)
    private static let heading = Pattern(#"^#{1,6}(?:\s+|$)(.*?)(?:\s+#+)?$"#)
    private static let code = Pattern(#"(`+)(?!`)(.+?)(?<!`)\1(?!`)"#)
    private static let escaped = Pattern(#"\\([\\`*_{}\[\]()#+\-.!|~>])"#)
    private static let target = #"\((?:<[^>]*>|(?:[^()]|\([^()]*\))*)\)"#
    private static let image = Pattern(#"!\[[^\]]*\]"# + target)
    private static let link = Pattern(#"\[((?:[^\[\]]|\[[^\[\]]*\])*)\]"# + target)
    private static let cutImage = Pattern(#"!\[[^\]]*(?:\]\([^)]*)?$"#)
    private static let cutLink = Pattern(#"\[([^\[\]]*)(?:\]\([^)]*)?$"#)
    private static let bareLink = Pattern(#"<(https?://[^\s>]+|mailto:[^\s>]+)>"#)
    private static let lineBreak = Pattern(#"(?i)<br\s*/?>"#)
    private static let address = Pattern(#"https?://[^\s*<>()（）【】“”、，。；]+"#)
    private static let pathPattern = Pattern(#"(?<![^\s、，（(“"'/])\*\*/(?![^*\s]*\*\*(?!/))"#)

    private static let bold = Pattern(#"(?!(?<=[A-Za-z0-9_)])\*\*[A-Za-z0-9_(])(?<!(?<!\*)/)\*\*(?=\S)(.+?)(?<=\S)\*\*"#)
    private static let underscored = Pattern(#"(?<![\p{L}\p{N}_/.])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])"#)
    private static let name = Pattern(#"^[A-Za-z0-9_]+$"#)
    private static let struck = Pattern(#"~~(?=\S)(.+?)(?<=\S)~~"#)
    private static let italic = Pattern(
        #"(?<=(.)|^)(?<![A-Za-z0-9_*)\]/.])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![A-Za-z0-9_*.])(?=(.)|$)"#)
    private static let letter = Pattern(#"[\p{L}\p{N}]"#)
    private static let underscoredItalic = Pattern(#"(?<![\p{L}\p{N}_/.])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])"#)
    private static let cutClosing = Pattern(#"[*_~`]+$"#)
    private static let cutOpening = Pattern([
        #"(?<![A-Za-z0-9_*/])\*{2,3}(?=[^\s*](?:(?!\*\*).)*$)"#,
        #"(?<![\p{L}\p{N}_*/)\]])\*(?=[^\s*./][^*]*$)"#,
        #"(?<![\p{L}\p{N}_/.])__(?=[^\s_](?:(?!__).)*$)"#,
        #"~~(?=\S(?:(?!~~).)*$)"#,
        #"`+(?=[^`]*$)"#
    ].joined(separator: "|"))
    private static let putAside = Pattern(#"\x00(\d+)\x00"#)
    private static let spaces = Pattern(#"\s+"#)
}

private struct Pattern: @unchecked Sendable {
    private let expression: NSRegularExpression

    init(_ pattern: String) {
        expression = try! NSRegularExpression(pattern: pattern)
    }

    func matches(_ text: String) -> Bool { groups(text) != nil }

    func groups(_ text: String) -> [String]? {
        expression.firstMatch(in: text, range: NSRange(location: 0, length: text.utf16.count)).map { Self.groups($0, in: text as NSString) }
    }

    func replace(_ text: String, with replacement: ([String]) -> String) -> String {
        let whole = text as NSString
        var result = "", end = 0
        for match in expression.matches(in: text, range: NSRange(location: 0, length: whole.length)) {
            result += whole.substring(with: NSRange(location: end, length: match.range.location - end)) + replacement(Self.groups(match, in: whole))
            end = NSMaxRange(match.range)
        }
        return end == 0 ? text : result + whole.substring(from: end)
    }

    private static func groups(_ match: NSTextCheckingResult, in text: NSString) -> [String] {
        (0..<match.numberOfRanges).map { match.range(at: $0).location == NSNotFound ? "" : text.substring(with: match.range(at: $0)) }
    }
}
