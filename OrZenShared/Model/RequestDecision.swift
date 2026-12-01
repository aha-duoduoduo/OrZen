import Foundation
import OrZenKit

/// A request decided in the composer by one of its choices: an agent's permission to run a command,
/// change or read a file or call a tool, or a plan to start, which words written there decline
/// instead; or an extension's, answered by its own buttons alone.
struct RequestDecision: Equatable {
    struct Choice: Identifiable, Equatable {
        enum Icon { case allow, allowAll, deny, denyAll, edits, asks, judges, open, password, later, other }
        let id: String
        let label: String
        let detail: String
        let icon: Icon
        /// Letting the agent do anything without asking, said in the warm color.
        let warm: Bool
        let answer: JSONValue
        /// A plan's mode, remembered for the next plan.
        var mode: String?
        /// An extension's button that takes the user's password with it.
        var password = false
    }

    /// An extension's picture: a method of it that answers `{ png: <base64> }`.
    struct Picture: Equatable {
        let method: String
        let params: [String: JSONValue]
    }

    let itemId: String
    let mark: RequestMark
    /// What kind of request, small beside the mark.
    let label: String
    /// A command, in code.
    var code = ""
    /// A file and its change.
    var file = ""
    var diff = ""
    /// A tool's own words.
    var text = ""
    /// Why it asks, under it.
    var why = ""
    /// What is asked, in bold.
    var main = ""
    var picture: Picture?
    /// The extension's word beside it, such as why it asks again, in the warm color.
    var note = ""
    var choices: [Choice] = []
    /// What writing in the composer does instead of a choice; nil when words cannot answer it.
    let placeholder: String?
    /// The agent a plan's mode is remembered for.
    var agent: String?
    /// Whose kept password a button sends: the machine's.
    var passwordKey = ""
    /// The password sent the last time was refused: the kept one is forgotten before the next.
    var passwordRejected = false
}

extension RequestDecision {
    /// The request as the composer asks it, in the words its card would use; the machine's own
    /// marked by the computer and named by its machine.
    @MainActor static func of(_ item: Item, conversation: Conversation?, host: HostModel, machine: Bool = false) -> RequestDecision {
        let card = TranscriptBuilder.request(item, cwd: conversation?.cwd ?? "")
        switch card.kind {
        case .plan:
            var decision = RequestDecision(itemId: item.id, mark: .plan, label: String(localized: "计划"), placeholder: String(localized: "修改计划"))
            decision.main = String(localized: "按这个计划开始？")
            guard let plan = PlanApproval.options(for: conversation, on: host) else {
                decision.choices = [Choice(id: "allow", label: String(localized: "开始"), detail: "", icon: .allow, warm: false, answer: ["decision": "allow"])]
                return decision
            }
            decision.agent = plan.agent
            // The mode chosen last first: a tap goes on as before.
            let modes = plan.modes.filter { $0.id == plan.chosen } + plan.modes.filter { $0.id != plan.chosen }
            decision.choices = modes.map { mode in
                Choice(id: mode.id, label: String(localized: "开始，\(mode.name)"), detail: mode.open ? String(localized: "不再询问任何操作") : "",
                       icon: mode.open ? .open : mode.id == "acceptEdits" ? .edits : mode.id == "auto" ? .judges : .asks, warm: mode.open,
                       answer: ["decision": "allow", "permissionMode": .string(mode.id)], mode: mode.id)
            }
            return decision
        case .choices(let title, let body):
            var decision = RequestDecision(itemId: item.id, mark: machine ? .machine : .choices, label: machine ? host.name : String(localized: "等你处理"), placeholder: nil)
            decision.main = title
            decision.why = body
            decision.picture = card.imageMethod.map { Picture(method: $0, params: card.imageParams) }
            decision.passwordRejected = card.passwordRejected
            decision.note = card.passwordRejected ? String(localized: "密码不对，请重新输入。") : card.note
            decision.passwordKey = host.connection.hostId ?? ""
            decision.choices = card.choices.map { choice in
                Choice(id: choice.id, label: choice.label, detail: "", icon: icon(of: choice), warm: false,
                       answer: ["choice": .string(choice.id)], password: choice.password)
            }
            .enumerated().sorted { (rank($0.element.icon), $0.offset) < (rank($1.element.icon), $1.offset) }.map(\.element)
            return decision
        case .permission(_, let body, let why, let monospace, let allowForSession, let diff):
            let action = item.data["action"]?.string
            let label = switch action {
            case "command": String(localized: "运行命令")
            case "file_change": String(localized: "修改文件")
            case "file_read": String(localized: "读取文件")
            default: String(localized: "调用 \(item.data["tool"]?.string ?? String(localized: "工具"))")
            }
            var decision = RequestDecision(itemId: item.id, mark: .permission(action), label: label, placeholder: String(localized: "换个做法"))
            if monospace { decision.code = body } else if action == "file_change" || action == "file_read" { decision.file = body } else { decision.text = body }
            decision.diff = diff
            decision.why = why
            decision.choices = [Choice(id: "allow", label: String(localized: "允许"), detail: "", icon: .allow, warm: false, answer: ["decision": "allow"])]
            if let rules = allowForSession {
                let detail = !rules.isEmpty ? String(localized: "以 \(rules.joined(separator: String(localized: "、"))) 开头的命令不再问")
                    : action == "file_change" ? String(localized: "这个对话里改文件不再问") : ""
                decision.choices.append(Choice(id: "allowForSession", label: action == "file_change" ? String(localized: "本对话都允许修改") : String(localized: "本对话都允许"),
                                               detail: detail, icon: .allowAll, warm: false, answer: ["decision": "allowForSession"]))
            }
            decision.choices.append(Choice(id: "deny", label: String(localized: "拒绝"), detail: "", icon: .deny, warm: false, answer: ["decision": "deny"]))
            return decision
        }
    }

    /// An extension's button by what it does, from its name and style: it names them for itself
    /// (UCU's `allow_session`, `deny_always`; the login's `later`).
    private static func icon(of choice: RequestChoice) -> Choice.Icon {
        let id = choice.id.lowercased()
        if choice.password { return id.contains("always") ? .allowAll : .password }
        if id.contains("deny") || id.contains("cancel") || choice.style == "destructive" { return id.contains("always") ? .denyAll : .deny }
        if id.contains("always") { return .allowAll }
        if id.contains("later") { return .later }
        return choice.style == "primary" || id.contains("allow") ? .allow : .other
    }

    /// What goes on first and what refuses last, as an agent's choices are: allow, allow always,
    /// the rest, deny.
    private static func rank(_ icon: Choice.Icon) -> Int {
        switch icon {
        case .allow, .password: 0
        case .allowAll: 1
        case .deny: 3
        case .denyAll: 4
        default: 2
        }
    }
}

extension RequestDecision.Choice.Icon {
    /// Its symbol (`ChoiceSymbols`); none for one that says nothing more than its words.
    var symbol: String? {
        switch self {
        case .allow: ChoiceSymbols.allow
        case .allowAll: ChoiceSymbols.allowAll
        case .deny: ChoiceSymbols.deny
        case .denyAll: ChoiceSymbols.denyAll
        case .edits: ChoiceSymbols.edits
        case .asks: ChoiceSymbols.asks
        case .judges: ChoiceSymbols.judges
        case .open: ChoiceSymbols.open
        case .password: ChoiceSymbols.password
        case .later: ChoiceSymbols.later
        case .other: nil
        }
    }
}
