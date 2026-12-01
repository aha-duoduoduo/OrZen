#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Quiet colors for code blocks: keywords, strings, numbers and comments, in one pass over the
/// text with no regular expressions, so a block of a few hundred lines takes well under a
/// millisecond. Languages it does not know get strings, numbers and comments only.
enum CodeHighlighter {
    private struct Language {
        var keywords: Set<String>
        var lineComments: [String]
        var blockComment: (open: String, close: String)?
        var tripleQuotes = false
        var backticks = false
    }

    private static let cLike = (open: "/*", close: "*/")

    private static let languages: [String: Language] = {
        let swift = Language(keywords: ["import", "func", "let", "var", "if", "else", "guard", "return", "for", "in", "while", "repeat", "switch", "case",
                                        "default", "break", "continue", "struct", "class", "enum", "protocol", "extension", "init", "deinit", "self",
                                        "Self", "super", "static", "private", "fileprivate", "public", "internal", "open", "final", "override",
                                        "mutating", "throws", "throw", "rethrows", "try", "catch", "do", "async", "await", "actor", "some", "any",
                                        "where", "is", "as", "nil", "true", "false", "typealias", "associatedtype", "inout", "defer", "lazy", "weak",
                                        "unowned", "get", "set", "willSet", "didSet", "subscript", "operator", "convenience", "required", "nonisolated",
                                        "isolated", "sending", "consuming", "borrowing", "@MainActor", "@Observable"],
                             lineComments: ["//"], blockComment: cLike)
        let script = Language(keywords: ["import", "export", "from", "default", "function", "return", "const", "let", "var", "if", "else", "for", "while",
                                         "do", "switch", "case", "break", "continue", "new", "class", "extends", "super", "this", "typeof", "instanceof",
                                         "in", "of", "async", "await", "try", "catch", "finally", "throw", "null", "undefined", "true", "false", "yield",
                                         "interface", "type", "enum", "implements", "public", "private", "protected", "readonly", "static", "as",
                                         "keyof", "declare", "namespace", "abstract", "satisfies", "void", "never", "unknown", "any"],
                              lineComments: ["//"], blockComment: cLike, backticks: true)
        let python = Language(keywords: ["import", "from", "as", "def", "return", "class", "if", "elif", "else", "for", "while", "in", "not", "and", "or",
                                         "is", "None", "True", "False", "try", "except", "finally", "raise", "with", "yield", "lambda", "pass",
                                         "break", "continue", "global", "nonlocal", "async", "await", "assert", "del", "self", "match", "case"],
                              lineComments: ["#"], blockComment: nil, tripleQuotes: true)
        let go = Language(keywords: ["package", "import", "func", "return", "var", "const", "type", "struct", "interface", "map", "chan", "go", "defer",
                                     "if", "else", "for", "range", "switch", "case", "default", "break", "continue", "select", "nil", "true", "false",
                                     "fallthrough", "goto", "make", "new", "len", "append", "error", "string", "int", "bool", "byte", "any"],
                          lineComments: ["//"], blockComment: cLike, backticks: true)
        let rust = Language(keywords: ["fn", "let", "mut", "const", "static", "if", "else", "match", "for", "in", "while", "loop", "break", "continue",
                                       "return", "struct", "enum", "trait", "impl", "pub", "crate", "mod", "use", "self", "Self", "super", "where",
                                       "as", "ref", "move", "async", "await", "dyn", "true", "false", "unsafe", "type", "Some", "None", "Ok", "Err"],
                            lineComments: ["//"], blockComment: cLike)
        let shell = Language(keywords: ["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function",
                                        "return", "export", "local", "set", "unset", "echo", "cd", "exit", "source", "sudo", "true", "false"],
                             lineComments: ["#"], blockComment: nil)
        let cFamily = Language(keywords: ["int", "char", "float", "double", "void", "long", "short", "unsigned", "signed", "const", "static", "struct",
                                          "union", "enum", "typedef", "if", "else", "for", "while", "do", "switch", "case", "default", "break",
                                          "continue", "return", "goto", "sizeof", "class", "public", "private", "protected", "virtual", "template",
                                          "typename", "namespace", "using", "new", "delete", "this", "true", "false", "nullptr", "NULL", "auto",
                                          "include", "define", "package", "import", "extends", "implements", "interface", "final", "override",
                                          "throws", "throw", "try", "catch", "finally", "fun", "val", "var", "when", "object", "data", "null"],
                               lineComments: ["//"], blockComment: cLike)
        let ruby = Language(keywords: ["def", "end", "class", "module", "if", "elsif", "else", "unless", "case", "when", "while", "until", "for", "in",
                                       "do", "return", "yield", "begin", "rescue", "ensure", "raise", "self", "nil", "true", "false", "require",
                                       "attr_accessor", "attr_reader", "lambda", "proc"],
                            lineComments: ["#"], blockComment: nil)
        let sql = Language(keywords: ["select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create", "table", "index",
                                      "drop", "alter", "join", "left", "right", "inner", "outer", "on", "group", "by", "order", "having", "limit",
                                      "and", "or", "not", "null", "as", "distinct", "union", "primary", "key", "references", "default", "with",
                                      "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE",
                                      "INDEX", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "GROUP", "BY", "ORDER", "HAVING", "LIMIT",
                                      "AND", "OR", "NOT", "NULL", "AS", "DISTINCT", "UNION", "PRIMARY", "KEY", "REFERENCES", "DEFAULT", "WITH"],
                           lineComments: ["--"], blockComment: cLike)
        let data = Language(keywords: ["true", "false", "null", "yes", "no"], lineComments: ["#"], blockComment: nil)
        let json = Language(keywords: ["true", "false", "null"], lineComments: [], blockComment: nil)
        let css = Language(keywords: ["important", "media", "import", "keyframes", "from", "to"], lineComments: [], blockComment: cLike)
        var table: [String: Language] = [:]
        for name in ["swift"] { table[name] = swift }
        for name in ["js", "jsx", "ts", "tsx", "javascript", "typescript", "mjs", "cjs"] { table[name] = script }
        for name in ["py", "python", "python3"] { table[name] = python }
        for name in ["go", "golang"] { table[name] = go }
        for name in ["rs", "rust"] { table[name] = rust }
        for name in ["sh", "bash", "zsh", "shell", "console", "fish"] { table[name] = shell }
        for name in ["c", "h", "cpp", "c++", "cc", "hpp", "objc", "objective-c", "m", "mm", "java", "kotlin", "kt", "cs", "csharp", "scala", "dart"] {
            table[name] = cFamily
        }
        for name in ["rb", "ruby"] { table[name] = ruby }
        for name in ["sql", "postgres", "sqlite", "mysql"] { table[name] = sql }
        for name in ["yaml", "yml", "toml", "ini", "conf", "dockerfile", "makefile"] { table[name] = data }
        for name in ["json", "jsonc", "json5"] { table[name] = json }
        for name in ["css", "scss", "less"] { table[name] = css }
        return table
    }()

    private enum Kind { case keyword, string, number, comment }

    /// Colors `text` in place; it already carries the code's font and its base color.
    static func color(_ text: NSMutableAttributedString, language: String?) {
        let name = (language ?? "").lowercased()
        let known = languages[name]
        // Unknown languages: comments in both common styles, strings, numbers.
        let rules = known ?? Language(keywords: [], lineComments: ["//", "#"], blockComment: cLike)
        let source = Array(text.string.utf16)
        let count = source.count
        var index = 0
        func starts(_ token: String, at position: Int) -> Bool {
            let units = Array(token.utf16)
            guard position + units.count <= count else { return false }
            for offset in 0..<units.count where source[position + offset] != units[offset] { return false }
            return true
        }
        func mark(_ kind: Kind, _ start: Int, _ end: Int) {
            guard end > start else { return }
            text.addAttribute(.foregroundColor, value: color(for: kind), range: NSRange(location: start, length: end - start))
        }
        func isWordStart(_ unit: UInt16) -> Bool { (65...90).contains(unit) || (97...122).contains(unit) || unit == 95 || unit == 64 }
        func isWord(_ unit: UInt16) -> Bool { isWordStart(unit) || (48...57).contains(unit) }
        let newline: UInt16 = 10
        while index < count {
            let unit = source[index]
            // Comments to the end of the line.
            if let marker = rules.lineComments.first(where: { starts($0, at: index) }),
               marker != "#" || index == 0 || source[index - 1] == 32 || source[index - 1] == 9 || source[index - 1] == newline {
                var end = index
                while end < count, source[end] != newline { end += 1 }
                mark(.comment, index, end)
                index = end
                continue
            }
            if let block = rules.blockComment, starts(block.open, at: index) {
                var end = index + block.open.utf16.count
                while end < count, !starts(block.close, at: end) { end += 1 }
                end = min(count, end + block.close.utf16.count)
                mark(.comment, index, end)
                index = end
                continue
            }
            // Strings: quotes, triple quotes, template strings.
            if unit == 34 || unit == 39 || (unit == 96 && rules.backticks) {
                let triple = rules.tripleQuotes && index + 2 < count && source[index + 1] == unit && source[index + 2] == unit
                var end = index + (triple ? 3 : 1)
                while end < count {
                    if source[end] == 92 { end += 2; continue }
                    if triple {
                        if end + 2 < count, source[end] == unit, source[end + 1] == unit, source[end + 2] == unit { end += 3; break }
                    } else if source[end] == unit {
                        end += 1
                        break
                    } else if source[end] == newline, unit != 96 {
                        break
                    }
                    end += 1
                }
                end = min(end, count)
                mark(.string, index, end)
                index = end
                continue
            }
            // Numbers not inside a word.
            if (48...57).contains(unit), index == 0 || !isWord(source[index - 1]) {
                var end = index + 1
                // A point belongs to the number only when a digit follows: `0...5` is a range.
                while end < count, isWord(source[end]) || (source[end] == 46 && end + 1 < count && (48...57).contains(source[end + 1])) { end += 1 }
                mark(.number, index, end)
                index = end
                continue
            }
            if isWordStart(unit) {
                var end = index + 1
                while end < count, isWord(source[end]) { end += 1 }
                if !rules.keywords.isEmpty, let word = String(utf16CodeUnits: Array(source[index..<end]), count: end - index) as String?,
                   rules.keywords.contains(word) {
                    mark(.keyword, index, end)
                }
                index = end
                continue
            }
            index += 1
        }
    }

    private static func color(for kind: Kind) -> PlatformColor {
        switch kind {
        case .keyword: Theme.codeKeyword
        case .string: Theme.codeString
        case .number: Theme.codeNumber
        case .comment: Theme.codeComment
        }
    }
}
