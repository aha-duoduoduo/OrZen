import Foundation

/// How the builder words a turn's parts: each step's line, the summaries after a turn (subagents,
/// changed files), notices, and the requests waiting for an answer.
extension TranscriptBuilder {
    // MARK: - Steps

    public func step(_ item: Item) -> Step {
        let data = item.data
        let input = data["input"]
        let tool = data["tool"]?.string ?? ""
        var glyph: Step.Glyph = item.status == "running" ? .running : (item.status == "failed" ? .failed : .dot)
        switch item.kind {
        case "command":
            let exit = data["exitCode"]?.int
            if item.status == "completed", (exit ?? 0) != 0 { glyph = .failed }
            let command = data["command"]?.string ?? input?["command"]?.string ?? tool
            var after = exit.map { $0 == 0 ? "" : String(localized: "退出码 \($0)", bundle: .module) } ?? ""
            if after.isEmpty, let seconds = Self.seconds(item), seconds >= 5 { after = TimeText.clock(seconds: seconds) }
            return Step(glyph: glyph, icon: .command, what: Self.shortCommand(shortPaths(command)), monospace: true, after: after)
        case "search":
            if let file = Self.fileRead(data) {
                return Step(glyph: glyph, icon: MediaKind.of(file) == .image ? .image : .read, what: Self.name(file))
            }
            // Antigravity (agy 1.5.29, 2026-12) gives its web search as a search, titled “"…" on Web”.
            if let query = input?["query"]?.string, tool.hasSuffix(" on Web") {
                return Step(glyph: glyph, icon: .web, what: query)
            }
            let pattern = data["pattern"]?.string ?? input?["pattern"]?.string ?? input?["path"]?.string ?? ""
            let matches = data["output"]?.string.map { $0.split(separator: "\n").count } ?? 0
            let grep = tool == "Grep"
            let after = matches > 0 ? (grep ? String(localized: "\(matches) 处", bundle: .module) : String(localized: "steps.results", defaultValue: "\(matches) 个", bundle: .module)) : ""
            return Step(glyph: glyph, icon: grep ? .search : .find, what: grep ? "“\(pattern)”" : pattern, monospace: true, after: after)
        case "file_change":
            let changes = data["changes"]?.array ?? []
            // Claude Code writes its plan to a file of its own before showing it.
            if let file = changes.first?["path"]?.string ?? input?["file_path"]?.string, Self.isPlanFile(file) {
                return Step(glyph: glyph, icon: .plan, what: String(localized: "写计划", bundle: .module))
            }
            let first = changes.first
            let icons: [String: StepIcon] = ["add": .create, "delete": .delete]
            var what = Self.name(first?["path"]?.string ?? input?["file_path"]?.string ?? "")
            if changes.count > 1 { what += " + \(changes.count - 1)" }
            var step = Step(glyph: glyph, icon: icons[first?["kind"]?.string ?? ""] ?? .edit, what: what)
            // Before the file's name has come (an agent that sends it only with the whole input):
            // what the step does, not its icon alone.
            if what.isEmpty { step.verb = String(localized: "修改文件", bundle: .module) }
            (step.added, step.removed) = diffStat(changes, input: input)
            return step
        case "web":
            if let query = data["query"]?.string ?? input?["query"]?.string {
                return Step(glyph: glyph, icon: .web, what: query)
            }
            let address = data["url"]?.string ?? input?["url"]?.string ?? ""
            return Step(glyph: glyph, icon: .link, what: URL(string: address)?.host() ?? address)
        case "subagent":
            // Codex's other collaboration calls: waiting for an agent, writing to it, closing it.
            if let verb = Self.agentCalls[tool] {
                return Step(glyph: glyph, icon: .agent, verb: verb, what: firstLine(data["prompt"]?.string ?? ""))
            }
            return Step(glyph: glyph, icon: .agent, what: plainLine(data["description"]?.string ?? data["prompt"]?.string ?? ""),
                        after: data["model"]?.string ?? "")
        case "tool" where tool == "Skill":
            // A skill by its name, and what it was asked for.
            return {
                var step = Step(glyph: glyph, icon: .skill, what: input?["skill"]?.string ?? input?["command"]?.string ?? tool)
                step.note = Self.oneLine(input?["args"]?.string ?? "")
                return step
            }()
        case "tool":
            let name = data["name"]?.string ?? tool
            // Claude Code's own tools said in words, as its others are; any other by its name.
            if let words = Self.namedTools[name] {
                return Step(glyph: glyph, icon: name == "EnterPlanMode" ? .plan : .command, what: words)
            }
            if tool == "imageGeneration" || (input?["path"]?.string).map({ MediaKind.of($0) == .image }) == true {
                return Step(glyph: glyph, icon: .image, what: name)
            }
            let server = data["server"]?.string ?? ""
            var step = Step(glyph: glyph, icon: .tool, what: server.isEmpty ? name : "\(server) · \(name)")
            step.note = Self.mainArgument(input)
            return step
        case "todo":
            let entries = data["entries"]?.array ?? []
            let current = entries.first { $0["status"]?.string == "in_progress" }?["text"]?.string
            return Step(glyph: glyph, icon: .todo, what: current ?? String(localized: "\(entries.count) 项待办", bundle: .module))
        case "reasoning":
            // Its first sentence, in Chinese once put into it; opened, the whole of it.
            return Step(glyph: glyph, icon: .think, what: Self.firstSentence(thought(item)))
        case "plan":
            return Step(glyph: glyph, icon: .plan, verb: String(localized: "计划", bundle: .module), what: plainLine(item.text))
        case "assistant", "notice":
            return Step(glyph: glyph, icon: .notice, what: plainLine(item.text))
        case "compaction":
            let words = switch item.status {
            case "running": String(localized: "正在压缩上下文", bundle: .module)
            case "failed": String(localized: "压缩上下文失败", bundle: .module)
            case "interrupted": String(localized: "压缩上下文已停止", bundle: .module)
            default: String(localized: "上下文已压缩", bundle: .module)
            }
            return Step(glyph: glyph, icon: .compact, what: words, after: data["error"]?.string ?? "")
        case "request":
            let decision = data["answer"]?["decision"]?.string
            // A question shows what you chose, in the order asked; several are counted, and open
            // to each with its answer.
            let chosen = answeredQuestions(data).map(\.answer).filter { !$0.isEmpty }
            let reply = data["answer"]?["message"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // An extension's button, by its name.
            let pressed = data["answer"]?["choice"]?.string.flatMap { choice in
                data["choices"]?.array?.first { $0["id"]?.string == choice }?["label"]?.string
            }
            let asked = data["questions"]?.array?.count ?? 0
            let what = asked > 1 ? String(localized: "\(asked) 个问题", bundle: .module) : requestTitle(item)
            let state: String
            var icon: StepIcon = .ask
            switch (item.status, decision) {
            case ("answered", "allow"): state = String(localized: "已允许", bundle: .module); icon = .allow
            case ("answered", "allowForSession"): state = String(localized: "本对话都允许", bundle: .module); icon = .allow
            case ("answered", "deny"): state = String(localized: "已拒绝", bundle: .module); icon = .deny
            case ("answered", _): state = ""
            case ("expired", _): state = String(localized: "已失效", bundle: .module); icon = .cancel
            default: state = String(localized: "已取消", bundle: .module); icon = .cancel
            }
            glyph = decision == "deny" ? .failed : .dot
            let said = pressed ?? (chosen.isEmpty ? reply : chosen.joined(separator: " · "))
            var step = Step(glyph: glyph, icon: icon, what: what, after: said.isEmpty ? state : said)
            step.answered = !said.isEmpty
            return step
        default:
            if let display = data["display"] {
                var icon: StepIcon = .notice
                switch display["status"]?.string {
                case "running": glyph = .running
                case "failed": glyph = .failed
                case "done": glyph = .check; icon = .done
                default: break
                }
                if display["conversation"]?.string != nil { icon = .message }
                let named = display["conversation"]?.string.flatMap { names[$0] }
                var step = Step(glyph: glyph, icon: icon, verb: display["title"]?.string ?? item.kind, what: named ?? display["text"]?.string ?? "")
                step.link = display["conversation"]?.string
                step.linkMachine = display["machine"]?.string
                return step
            }
            return Step(glyph: glyph, icon: .tool, what: tool.isEmpty ? item.kind : tool)
        }
    }

    /// A thought's words as shown: put into Chinese, when it is shown so.
    func thought(_ item: Item) -> String {
        showingTranslation.contains(item.id) ? translations[item.id] ?? item.text : item.text
    }

    /// The first sentence of a text's first paragraph, without its marks: a line's worth.
    static func firstSentence(_ text: String) -> String {
        let line = unmarked(text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? "")
        guard let end = line.firstMatch(of: /[。！？]|[.!?](?=\s)/) else { return line }
        return String(line[..<end.range.upperBound])
    }

    static func oneLine(_ text: String) -> String {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        return line.count > 80 ? String(line.prefix(80)) + "…" : line
    }

    /// A tool call's main argument, said after its name: what it is about (an app, an address, a
    /// query, a path), else its first short text.
    static func mainArgument(_ input: JSONValue?) -> String {
        guard let fields = input?.object, !fields.isEmpty else { return "" }
        for key in ["app", "url", "query", "q", "path", "file_path", "name", "title", "text", "prompt", "command", "pattern", "target", "id"] {
            if let value = fields[key]?.string, !value.isEmpty { return oneLine(value) }
        }
        let first = fields.keys.sorted().lazy.compactMap { fields[$0]?.string }.first { !$0.isEmpty && $0.count <= 80 }
        return first.map(oneLine) ?? ""
    }

    /// How long a step took, from when it started to when it ended.
    static func seconds(_ item: Item) -> Double? {
        guard let from = TimeText.date(item.createdAt), let to = TimeText.date(item.completedAt) else { return nil }
        return max(0, to.timeIntervalSince(from))
    }

    /// The file a `search` step read, "" while its path has not come; nil for one that searched.
    /// Agents name the step differently ("Read", Pi's "read", the title "File …" from Antigravity
    /// and OpenCode), so a path without anything looked for tells it.
    static func fileRead(_ data: JSONValue) -> String? {
        let input = data["input"], tool = data["tool"]?.string?.lowercased() ?? ""
        let path = data["path"]?.string ?? input?["file_path"]?.string
        if ["read", "notebookread"].contains(tool) { return path ?? "" }
        guard let path, !["ls", "find", "glob", "grep"].contains(tool),
              data["pattern"]?.string == nil, input?["pattern"]?.string == nil, input?["query"]?.string == nil else { return nil }
        return path
    }

    /// A file by its name only: where it is shows once the step is opened.
    static func name(_ path: String) -> String {
        let name = (path as NSString).lastPathComponent
        return name.isEmpty ? path : name
    }

    /// A command as its line says it: its first line without what only sets it up (a change of
    /// folder, variables), paths by their names, and a script written into it named as one.
    static func shortCommand(_ command: String) -> String {
        let firstLine = command.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        var line = Substring(firstLine)
        // `cd folder && …`, `cd folder; …`, `NAME=value; …`, `NAME=value …`, `NAME=$(…) && …`: the
        // setting up, skipped while something follows it.
        while let rest = afterSetup(line), !rest.isEmpty { line = rest }
        // A script handed in after `<<`: the program and that it runs one.
        if let mark = line.range(of: "<<") {
            var head = line[..<mark.lowerBound].trimmingCharacters(in: .whitespaces)
            if head.hasSuffix(" -") { head = String(head.dropLast(2)) }
            let program = head.split(separator: " ").first.map(String.init) ?? head
            line = Substring(head == program ? String(localized: "\(program) 脚本", bundle: .module) : head)
        }
        // Paths by their last part; web addresses stay whole.
        let path = /[\w.~@+\-$]*(?:\/[\w.@+\-]+)+/
        let words = line.split(separator: " ", omittingEmptySubsequences: false).map { word -> String in
            guard word.contains("/") else { return String(word) }
            var text = Substring(word)
            // The marks that end a command or an argument stay after the path's name.
            var end = ""
            while let last = text.last, ";,)|&".contains(last) { end = String(last) + end; text = text.dropLast() }
            // A path in quotes keeps them; an argument that only has slashes in it, as an
            // expression for sed does, stays as it is.
            var open = "", close = ""
            if let first = text.first, "\"'".contains(first) { open = String(first); text = text.dropFirst() }
            if !open.isEmpty, text.hasSuffix(open) { close = open; text = text.dropLast() }
            guard open.isEmpty || !close.isEmpty, (try? path.wholeMatch(in: text)) != nil, let slash = text.lastIndex(of: "/") else { return String(word) }
            return open + text[text.index(after: slash)...] + close + end
        }
        let short = words.joined(separator: " ").trimmingCharacters(in: .whitespaces)
        let lines = command.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n").count
        return lines > 1 && !line.contains("脚本") && !firstLine.contains("<<") ? short + " …" : short
    }

    /// The command after one piece of setting up at its start (a change of folder, a variable,
    /// one set from a command's output), and the `&&` or `;` that joins them; nil when it does not
    /// start with one. Quotes and `$(…)` are skipped whole, so what they hold does not end it.
    private static func afterSetup(_ line: Substring) -> Substring? {
        var rest = line.drop { $0 == " " }
        func skipWord() {
            var depth = 0
            var quote: Character?
            while let next = rest.first {
                if let open = quote {
                    if next == open { quote = nil }
                } else if next == "\"" || next == "'" {
                    quote = next
                } else if next == "(" {
                    depth += 1
                } else if next == ")" {
                    depth -= 1
                } else if depth <= 0, next == " " || next == ";" || next == "&" {
                    return
                }
                rest = rest.dropFirst()
            }
        }
        if rest.hasPrefix("cd ") {
            rest = rest.dropFirst(3).drop { $0 == " " }
            skipWord()
        } else if let equals = rest.firstIndex(of: "="), rest[..<equals].wholeMatch(of: /[A-Za-z_][A-Za-z0-9_]*/) != nil {
            rest = rest[rest.index(after: equals)...]
            skipWord()
        } else {
            return nil
        }
        rest = rest.drop { $0 == " " }
        if rest.hasPrefix("&&") { rest = rest.dropFirst(2) } else if rest.hasPrefix(";") { rest = rest.dropFirst() }
        return rest.drop { $0 == " " }
    }

    /// How many steps of a kind, on a line of several: the number with its unit, each language
    /// its own way (“3 命令”, “3 commands”).
    private static func counted(_ icon: StepIcon, _ count: Int) -> String {
        switch icon {
        case .command: String(localized: "steps.commands", defaultValue: "\(count) 命令", bundle: .module)
        case .read, .edit, .create, .delete, .image: String(localized: "steps.files", defaultValue: "\(count) 文件", bundle: .module)
        case .search, .web: String(localized: "steps.searches", defaultValue: "\(count) 搜索", bundle: .module)
        case .find: String(localized: "steps.finds", defaultValue: "\(count) 查找", bundle: .module)
        case .link: String(localized: "steps.pages", defaultValue: "\(count) 网页", bundle: .module)
        case .todo: String(localized: "steps.todos", defaultValue: "\(count) 待办", bundle: .module)
        case .agent: String(localized: "steps.subagents", defaultValue: "\(count) 子代理", bundle: .module)
        default: String(localized: "steps.tools", defaultValue: "\(count) 工具", bundle: .module)
        }
    }

    /// A line for several steps, by what they did: the commands, files read and changed, searches,
    /// the web, tools, each with its icon and number; thinking and permissions given are part of
    /// the work, not counted. Past three kinds, the three with most and how many steps more.
    func summary(of steps: [Item]) -> Step {
        var order: [StepIcon] = [], counts: [StepIcon: Int] = [:]
        var read = Set<String>(), changed = Set<String>()
        var added = 0, removed = 0, failed = 0
        func count(_ icon: StepIcon, by amount: Int = 1) {
            if counts[icon] == nil { order.append(icon) }
            counts[icon, default: 0] += amount
        }
        for item in steps {
            let data = item.data
            let line = step(item)
            if line.glyph == .failed, item.kind != "request" { failed += 1 }
            switch item.kind {
            case "reasoning", "request": continue
            case "search" where Self.fileRead(data) != nil:
                let file = Self.fileRead(data) ?? ""
                if read.insert(file.isEmpty ? item.id : file).inserted { count(.read) }
            case "file_change":
                let changes = data["changes"]?.array ?? []
                let paths = changes.compactMap { $0["path"]?.string }.filter { !Self.isPlanFile($0) }
                let fresh = (paths.isEmpty ? [item.id] : paths).filter { changed.insert($0).inserted }
                if !fresh.isEmpty { count(.edit, by: fresh.count) } else if counts[.edit] == nil { count(.edit, by: 0) }
                if item.status == "completed" {
                    let counted = diffStat(changes, input: data["input"])
                    added += counted.added
                    removed += counted.removed
                }
            default:
                // Each kind under the icon its line has; a picture read counts with the files.
                let icon = line.icon == .image ? StepIcon.read : (line.icon == .create || line.icon == .delete ? .edit : line.icon)
                count([.command, .read, .edit, .search, .find, .web, .link, .todo, .agent].contains(icon) ? icon : .tool)
            }
        }
        order.removeAll { (counts[$0] ?? 0) == 0 }
        var shown = order
        var more = 0
        if order.count > 3 {
            let top = Set(order.sorted { (counts[$0] ?? 0) > (counts[$1] ?? 0) }.prefix(3))
            shown = order.filter(top.contains)
            more = order.filter { !top.contains($0) }.reduce(0) { $0 + (counts[$1] ?? 0) }
        }
        let running = steps.contains { $0.status == "running" }
        guard let first = shown.first else {
            // Only thought: what it thought last, as its own line says it.
            if let thought = steps.last(where: { $0.kind == "reasoning" }) {
                var line = step(thought)
                line.glyph = running ? .running : .dot
                return line
            }
            return Step(glyph: running ? .running : .dot, icon: .notice, what: String(localized: "\(steps.count) 步", bundle: .module))
        }
        var line = Step(glyph: running ? .running : .dot, icon: first, what: "")
        line.counts = shown.map { StepCount(icon: $0, count: counts[$0] ?? 0, text: Self.counted($0, counts[$0] ?? 0)) }
        line.more = more
        line.failed = failed
        line.added = added
        line.removed = removed
        return line
    }

    func diffStat(_ changes: [JSONValue], input: JSONValue?) -> (added: Int, removed: Int) {
        var added = 0, removed = 0
        let diffs = changes.compactMap { $0["diff"]?.string }
        if !diffs.isEmpty {
            for diff in diffs {
                for line in diff.split(separator: "\n", omittingEmptySubsequences: false) {
                    if line.hasPrefix("+") && !line.hasPrefix("+++") { added += 1 }
                    if line.hasPrefix("-") && !line.hasPrefix("---") { removed += 1 }
                }
            }
        } else if let old = input?["old_string"]?.string, let new = input?["new_string"]?.string {
            let lines = Self.edit(old: old, new: new)
            added = lines.filter { $0.hasPrefix("+") }.count
            removed = lines.filter { $0.hasPrefix("-") }.count
        }
        return (added, removed)
    }

    // MARK: - Summaries, notices, requests

    /// Latin letters and digits stand apart from the Chinese next to them, as the app's own
    /// sentences write them: a description the agent wrote in English joins the line that way.
    static func spacedLatin(_ text: String) -> String {
        text.replacingOccurrences(of: #"(?<=\p{Han})(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])(?=\p{Han})"#, with: " ", options: .regularExpression)
    }

    func summaries(_ items: [Item], omitted: OmittedWork) -> [Summary] {
        var result: [Summary] = []
        let agents = items.filter(Self.startsSubagent)
        let running = agents.filter { $0.status == "running" || $0.data["display"]?["status"]?.string == "running" }.count
        // Only while one still runs: once all are done, their steps say so where they ran.
        if running > 0 {
            if agents.count == 1 {
                let only = agents[0]
                let what = only.data["description"]?.string ?? only.data["title"]?.string ?? String(localized: "子代理", bundle: .module)
                result.append(Summary(icon: .agents, running: true, text: Self.spacedLatin(what),
                                      detail: only.data["agent"]?.string ?? ""))
            } else {
                let detail = String(localized: "\(running) 个在运行，\(agents.count - running) 个完成", bundle: .module)
                result.append(Summary(icon: .agents, running: true, text: String(localized: "\(agents.count) 个子代理", bundle: .module), detail: detail))
            }
        }
        // The turn's snapshot knows every file it changed, the agent's tools or not; without one,
        // the edits the agent reported.
        if let checkpoint = items.last(where: { $0.kind == "x.checkpoints.turn" }) {
            let files = checkpoint.data["files"]?.array ?? []
            guard !files.isEmpty else { return result }
            let total = checkpoint.data["total"]?.int ?? files.count
            // No names until it is opened: several files by their number, one by its lines alone.
            let added = files.reduce(0) { $0 + ($1["added"]?.int ?? 0) }, removed = files.reduce(0) { $0 + ($1["removed"]?.int ?? 0) }
            let bare = total == 1 && (added > 0 || removed > 0)
            var summary = Summary(icon: total == 1 ? .file : .files, running: false,
                                  text: bare ? "" : String(localized: "\(total) 文件", bundle: .module), detail: "")
            summary.added = added
            summary.removed = removed
            summary.key = checkpoint.id
            summary.opened = openedSteps.contains(checkpoint.id)
            result.append(summary)
            return result
        }
        var paths = Set(omitted.parts.flatMap(\.part.paths))
        var added = omitted.parts.reduce(0) { $0 + $1.part.added }, removed = omitted.parts.reduce(0) { $0 + $1.part.removed }
        for item in items where item.kind == "file_change" && item.status == "completed" {
            let changes = item.data["changes"]?.array ?? []
            for change in changes { if let path = change["path"]?.string, !Self.isPlanFile(path) { paths.insert(path) } }
            let counts = diffStat(changes, input: item.data["input"])
            added += counts.added
            removed += counts.removed
        }
        if !paths.isEmpty {
            // One file by its lines alone, when they are known.
            let bare = paths.count == 1 && (added > 0 || removed > 0)
            var summary = Summary(icon: paths.count == 1 ? .file : .files, running: false,
                                  text: bare ? "" : String(localized: "\(paths.count) 文件", bundle: .module), detail: "")
            summary.added = added
            summary.removed = removed
            result.append(summary)
        }
        return result
    }

    /// Claude Code's tools that have no kind of their own.
    static let namedTools: [String: String] = [
        "EnterPlanMode": String(localized: "进入计划模式", bundle: .module),
        "BashOutput": String(localized: "查看命令输出", bundle: .module),
        "KillShell": String(localized: "停止后台命令", bundle: .module),
        "KillBash": String(localized: "停止后台命令", bundle: .module)
    ]

    /// What went wrong, by the Host's class of failure, in the app's language.
    static let failures: [String: String] = [
        "usage_limit": String(localized: "额度用完了", bundle: .module),
        "context_full": String(localized: "上下文满了", bundle: .module),
        "auth": String(localized: "Agent 需要重新登录", bundle: .module),
        "provider": String(localized: "模型服务出错", bundle: .module),
        "transport": String(localized: "和 Agent 的连接断了", bundle: .module),
        "refused": String(localized: "模型拒绝了这次请求", bundle: .module),
        "host_restart": String(localized: "Host 重启，这一轮中断了", bundle: .module),
        "session": String(localized: "这个对话的 Agent 会话无法续接", bundle: .module)
    ]

    /// Failures the Host words itself, not an agent: its message only says the kind again.
    static let hostWorded: Set<String> = ["host_restart"]

    /// `model`: the failed turn's model, named when it is the one that could not be used.
    func notice(_ item: Item, model: String? = nil) -> Notice {
        if item.kind == "error" {
            // Recorded before the Host had a class for it, the agent's own code still says so.
            let failure = item.data["code"]?.string == "model_not_found" ? "model" : item.data["class"]?.string ?? ""
            var notice: Notice
            if failure == "model" {
                // Said in full here; the agent's words would only repeat it.
                notice = Notice(tone: .failure, text: model.map { String(localized: "无法使用模型 \($0)", bundle: .module) }
                                ?? String(localized: "无法使用这个模型", bundle: .module), detail: nil)
            } else {
                // The kind of failure in a few words; the agent's own message under it, or when a
                // limit lifts.
                let message = firstLine(item.data["message"]?.string ?? "")
                let known = Self.failures[failure]
                var detail = known != nil && !message.isEmpty && !Self.hostWorded.contains(failure) ? message : nil
                if let date = TimeText.date(item.data["resetAt"]?.string) {
                    detail = String(localized: "\(TimeText.reset(date)) 恢复", bundle: .module)
                }
                notice = Notice(tone: .failure, text: known ?? (message.isEmpty ? String(localized: "失败了", bundle: .module) : message), detail: detail)
            }
            notice.failureClass = failure.isEmpty ? nil : failure
            return notice
        }
        let display = item.data["display"]
        return Notice(tone: .info, text: display?["title"]?.string ?? item.text, detail: display?["text"]?.string)
    }

    /// A question request's questions, each with what was answered to it, in the order asked.
    func answeredQuestions(_ data: JSONValue) -> [(question: String, answer: String)] {
        let answers = data["answer"]?["answers"]?.object ?? [:]
        func picked(_ value: JSONValue?) -> String {
            (value?.array?.compactMap(\.string) ?? [value?.string].compactMap { $0 }).joined(separator: String(localized: "、", bundle: .module))
        }
        let questions = data["questions"]?.array ?? []
        guard !questions.isEmpty else { return answers.sorted { $0.key < $1.key }.map { ("", picked($0.value)) } }
        return questions.enumerated().map { index, question in
            (question["question"]?.string ?? "", picked(answers[question["id"]?.string ?? "q\(index + 1)"]))
        }
    }

    func requestTitle(_ item: Item) -> String {
        let data = item.data
        if let title = data["title"]?.string, !title.isEmpty { return title }
        if data["request"]?.string == "question" { return data["questions"]?.array?.first?["question"]?.string ?? String(localized: "提问", bundle: .module) }
        if data["request"]?.string == "plan" { return String(localized: "计划确认", bundle: .module) }
        if let file = data["input"]?["file_path"]?.string ?? data["input"]?["path"]?.string { return path(file) }
        return firstLine(data["input"]?["command"]?.string ?? data["tool"]?.string ?? String(localized: "请求", bundle: .module))
    }

    /// A request in the words the composer asks it, its paths short from the conversation's folder
    /// `cwd`.
    public static func request(_ item: Item, cwd: String) -> RequestCard {
        TranscriptBuilder(cwd: cwd, agentName: { $0 }, modelName: { _, _ in nil }, toggled: [], markdown: { _ in [] }).requestCard(item)
    }

    func requestCard(_ item: Item) -> RequestCard {
        var card = RequestCard(itemId: item.id, kind: requestKind(item))
        let data = item.data
        card.choices = (data["choices"]?.array ?? []).map {
            RequestChoice(id: $0["id"]?.string ?? "", label: $0["label"]?.string ?? "", style: $0["style"]?.string, password: $0["password"]?.bool == true)
        }
        card.imageMethod = data["image"]?["method"]?.string
        card.imageParams = data["image"]?["params"]?.object ?? [:]
        card.note = data["note"]?.string ?? ""
        card.passwordRejected = data["passwordRejected"]?.bool == true
        return card
    }

    func requestKind(_ item: Item) -> RequestCard.Kind {
        let data = item.data
        if data["choices"] != nil { return .choices(title: data["title"]?.string ?? "", body: data["description"]?.string ?? "") }
        switch data["request"]?.string {
        case "plan":
            return .plan
        default:
            let input = data["input"]
            let action = data["action"]?.string ?? "tool"
            let title: String
            var body: String
            var monospace = false
            var diff = ""
            switch action {
            case "command":
                title = String(localized: "想运行命令", bundle: .module)
                body = input?["command"]?.string ?? data["title"]?.string ?? ""
                monospace = true
            case "file_change":
                title = String(localized: "想修改文件", bundle: .module)
                body = path(input?["file_path"]?.string ?? input?["path"]?.string ?? data["title"]?.string ?? "")
                diff = changes(data).first?.text ?? ""
            case "file_read":
                title = String(localized: "想读取文件", bundle: .module)
                body = path(input?["file_path"]?.string ?? input?["path"]?.string ?? data["title"]?.string ?? "")
            default:
                let tool = data["tool"]?.string ?? String(localized: "工具", bundle: .module)
                title = String(localized: "想调用 \(tool)", bundle: .module)
                body = data["title"]?.string ?? data["description"]?.string ?? ""
            }
            if body.isEmpty { body = data["title"]?.string ?? "" }
            let why = data["description"]?.string ?? input?["description"]?.string ?? ""
            return .permission(title: title, body: body, why: why == body ? "" : why, monospace: monospace,
                               allowForSession: data["canAllowForSession"]?.bool == true ? (data["sessionRules"]?.array?.compactMap(\.string) ?? []) : nil,
                               diff: diff)
        }
    }

    /// Where Claude Code keeps the plans it writes in plan mode.
    static func isPlanFile(_ path: String) -> Bool { path.contains("/.claude/plans/") }
}
