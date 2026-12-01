import Foundation

/// What an opened step shows under its line: the command and its output, a file's changes, the
/// full text of a thought or a plan.
public struct StepDetail: Sendable, Equatable {
    public enum Style: Sendable, Equatable {
        /// Output as the tool printed it, in a fixed-width font.
        case output
        /// A change: lines starting with `+` were added, `-` removed.
        case diff
        /// Text to read.
        case prose
        /// Changed files, a line each: path, lines added and removed, tab-separated.
        case files
        /// An image the step read, looked at or made: its path on the Host's machine, or the copy
        /// of one its tool handed back (`attachment`).
        case image
        /// Sound a tool handed back, the copy in `attachment`.
        case audio
    }
    public var style: Style
    /// A line above the text, such as the command that ran or the file that changed.
    public var title: String?
    public var text: String
    public var depth = 0
    /// Shown in full rather than folded after its first lines.
    public var full = false
    /// A subagent's task or report, around its own steps: the text lines up with theirs.
    public var aroundSteps = false
    /// Under a line with no glyph, as a message's source line: the box starts where answers do.
    public var underSource = false
    public var attachment: AttachmentRef?
    /// The step an image path came from: what the path held then, as `MediaRef.shownBy`.
    public var shownBy: String?
    /// A thought in English: its item, to put it into Chinese by; `translated` while it shows so.
    public var translatable: String?
    public var translated = false
    public var translating = false

    public init(style: Style, title: String? = nil, text: String) {
        self.style = style; self.title = title; self.text = text
    }
}

extension TranscriptBuilder {
    private static func picture(_ file: String, from item: Item) -> StepDetail {
        var detail = StepDetail(style: .image, text: file)
        detail.shownBy = item.id
        return detail
    }

    /// A text all on its step's line: it has more to show only where the line is too narrow for it.
    func fitsItsLine(_ item: Item) -> Bool {
        if item.kind == "reasoning" {
            // Its line holds its first sentence: whole there, it has nothing more to show.
            let text = thought(item).trimmingCharacters(in: .whitespacesAndNewlines)
            return Self.firstSentence(text) == text
        }
        guard ["plan", "assistant", "notice"].contains(item.kind) else { return false }
        let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return firstLine(text) == text
    }

    /// The details of a step: those shown before its subagent's own steps, and those after.
    func details(_ item: Item) -> (before: [StepDetail], after: [StepDetail]) {
        let data = item.data
        let input = data["input"]
        let output = data["output"]?.string ?? ""
        switch item.kind {
        case "command":
            let command = data["command"]?.string ?? input?["command"]?.string ?? ""
            return ([StepDetail(style: .output, title: "$ " + command, text: output.isEmpty ? (item.status == "running" ? "" : String(localized: "没有输出", bundle: .module)) : output)], [])
        case "search", "web":
            if let file = data["path"]?.string ?? input?["file_path"]?.string, MediaKind.of(file) == .image {
                return ([Self.picture(file, from: item)], [])
            }
            return (output.isEmpty ? [] : [StepDetail(style: .output, text: output)], [])
        case "file_change":
            return (changes(data), [])
        case "tool":
            // Codex looking at an image, or making one.
            if let file = data["tool"]?.string == "imageGeneration" ? data["output"]?.string : input?["path"]?.string, MediaKind.of(file) == .image {
                return ([Self.picture(file, from: item)], [])
            }
            var result: [StepDetail] = []
            if let input, input != .object([:]) { result.append(StepDetail(style: .output, title: String(localized: "输入", bundle: .module), text: Self.json(input))) }
            if !output.isEmpty { result.append(StepDetail(style: .output, title: String(localized: "结果", bundle: .module), text: output)) }
            for attachment in AttachmentRef.list(data["media"]) {
                let kind = MediaKind.of(attachment)
                guard kind == .image || kind == .audio else { continue }
                var detail = StepDetail(style: kind == .image ? .image : .audio, text: attachment.name)
                detail.attachment = attachment
                result.append(detail)
            }
            return (result, [])
        case "subagent":
            let prompt = data["prompt"]?.string ?? ""
            let report = Self.report(output)
            var task = StepDetail(style: .prose, title: String(localized: "任务", bundle: .module), text: prompt)
            var result = StepDetail(style: .prose, title: String(localized: "结果", bundle: .module), text: report)
            task.aroundSteps = true
            result.aroundSteps = true
            return (prompt.isEmpty ? [] : [task], report.isEmpty ? [] : [result])
        case "reasoning":
            let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return ([], []) }
            let shown = showingTranslation.contains(item.id) ? translations[item.id] : nil
            var detail = StepDetail(style: .prose, text: shown ?? text)
            if Self.mostlyEnglish(text) {
                detail.translatable = item.id
                detail.translated = shown != nil
                detail.translating = translating.contains(item.id)
            }
            return ([detail], [])
        case "plan", "assistant", "notice":
            let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return (text.isEmpty ? [] : [StepDetail(style: .prose, text: text)], [])
        case "todo":
            let marks = ["completed": "☑", "in_progress": "◐"]
            let lines = (data["entries"]?.array ?? []).map { entry in
                "\(marks[entry["status"]?.string ?? ""] ?? "☐") \(entry["text"]?.string ?? "")"
            }
            return (lines.isEmpty ? [] : [StepDetail(style: .prose, text: lines.joined(separator: "\n"))], [])
        case "request":
            // Several questions: each, with its answer; one is all on the step's line.
            let answered = answeredQuestions(data).filter { !$0.answer.isEmpty }
            if data["request"]?.string == "question" {
                return (answered.count > 1 ? answered.map { StepDetail(style: .prose, title: $0.question, text: $0.answer) } : [], [])
            }
            let asked = input?["command"]?.string ?? input?["file_path"]?.string ?? data["title"]?.string ?? ""
            return (asked.isEmpty ? [] : [StepDetail(style: .output, text: asked)], [])
        case "x.checkpoints.turn":
            let files = data["files"]?.array ?? []
            // Each file with its counts and the turn, to open its changes by.
            return (files.isEmpty ? [] : [StepDetail(style: .files, text: files.map { file in
                "\(file["path"]?.string ?? "")\t\(file["added"]?.int ?? 0)\t\(file["removed"]?.int ?? 0)\t\(item.turnId ?? "")"
            }.joined(separator: "\n"))], [])
        default:
            let display = data["display"]
            let text = display?["detail"]?.string ?? ""
            return (text.isEmpty ? [] : [StepDetail(style: .prose, text: text)], [])
        }
    }

    /// Each changed file with its lines: the agent's own diff when it sent one (Codex), else the
    /// edit worked out from the tool's input (Claude Code's Edit, MultiEdit and Write).
    func changes(_ data: JSONValue) -> [StepDetail] {
        let input = data["input"]
        let list = data["changes"]?.array ?? []
        let diffs = list.compactMap { change -> StepDetail? in
            guard let diff = change["diff"]?.string, !diff.isEmpty else { return nil }
            return StepDetail(style: .diff, title: path(change["path"]?.string ?? ""), text: Self.hunks(diff))
        }
        if !diffs.isEmpty { return diffs }
        let file = path(input?["file_path"]?.string ?? input?["notebook_path"]?.string ?? list.first?["path"]?.string ?? "")
        var lines: [String] = []
        if let edits = input?["edits"]?.array {
            for (index, edit) in edits.enumerated() {
                if index > 0 { lines.append("") }
                lines += Self.edit(old: edit["old_string"]?.string ?? "", new: edit["new_string"]?.string ?? "")
            }
        } else if let old = input?["old_string"]?.string, let new = input?["new_string"]?.string {
            lines = Self.edit(old: old, new: new)
        } else if var content = input?["content"]?.string ?? input?["new_source"]?.string {
            if content.hasSuffix("\n") { content.removeLast() }
            lines = content.split(separator: "\n", omittingEmptySubsequences: false).map { "+" + $0 }
        }
        return lines.isEmpty ? [] : [StepDetail(style: .diff, title: file, text: lines.joined(separator: "\n"))]
    }

    /// An edit as lines removed and added. Lines it keeps at either end are not a change: the
    /// nearest line with text on each side stays, unmarked, to show where the change is.
    static func edit(old: String, new: String) -> [String] {
        func lines(_ text: String) -> [Substring] { text.isEmpty ? [] : text.split(separator: "\n", omittingEmptySubsequences: false) }
        func blank(_ line: Substring) -> Bool { line.allSatisfy(\.isWhitespace) }
        let before = lines(old), after = lines(new)
        var head = 0
        while head < before.count, head < after.count, before[head] == after[head] { head += 1 }
        var tail = 0
        while tail < before.count - head, tail < after.count - head, before[before.count - 1 - tail] == after[after.count - 1 - tail] { tail += 1 }
        let end = before.count - tail
        let first = (max(0, head - 3)..<head).last { !blank(before[$0]) } ?? head
        let last = (end..<min(before.count, end + 3)).first { !blank(before[$0]) }.map { $0 + 1 } ?? end
        return before[first..<head].map { " " + $0 } + before[head..<end].map { "-" + $0 } + after[head..<(after.count - tail)].map { "+" + $0 }
            + before[end..<last].map { " " + $0 }
    }

    /// A unified diff without the file headers, which the title already names.
    static func hunks(_ diff: String) -> String {
        diff.split(separator: "\n", omittingEmptySubsequences: false)
            .filter { !$0.hasPrefix("diff --git") && !$0.hasPrefix("index ") && !$0.hasPrefix("--- ") && !$0.hasPrefix("+++ ") }
            .joined(separator: "\n")
    }

    /// A subagent's report without the frame Claude Code put around it for the model (the Host
    /// takes it off now; conversations from before still have it).
    public static func report(_ output: String) -> String {
        let marker = "The report follows:"
        guard output.hasPrefix("[Subagent hand-back]"), let start = output.range(of: marker) else { return output }
        var body = String(output[start.upperBound...])
        if let tail = body.range(of: "\nagentId: ") { body = String(body[..<tail.lowerBound]) }
        return body.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.hasPrefix("  ") ? String($0.dropFirst(2)) : String($0) }
            .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func json(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
}
