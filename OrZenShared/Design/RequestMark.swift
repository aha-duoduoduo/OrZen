/// What waits for you, by the system's symbol for it, as quiet as the steps' symbols in the
/// transcript, beside the words that name it (chosen by the user on 2026-11-12, after the dots that
/// moved): a question, an extension's request, a command to run, a tool to call, a file to change or
/// to read, a plan to start; and the machine's own, a system dialog no conversation asked, by the
/// computer (2026-11-18). What the transcript's steps also show takes their symbol, the same one
/// for the same meaning (the user, 2026-11-28): reading a file is the step's read, a plan the
/// step's plan, changing a file the step's pen.
enum RequestMark {
    case ask, choices, command, tool, edit, read, plan, machine

    /// A permission's mark by what it is for: `command`, `file_change`, `file_read`, or a tool.
    static func permission(_ action: String?) -> RequestMark {
        switch action {
        case "command": .command
        case "file_change": .edit
        case "file_read": .read
        default: .tool
        }
    }

    var symbol: String {
        switch self {
        case .ask: StepSymbols.name(.ask)
        case .choices: "hand.raised"
        case .command: StepSymbols.name(.command)
        case .tool: StepSymbols.name(.tool)
        case .edit: StepSymbols.name(.edit)
        case .read: StepSymbols.name(.read)
        case .plan: StepSymbols.name(.plan)
        case .machine: "desktopcomputer"
        }
    }
}

/// What a request's choices are marked by, the notifications' buttons too (`RequestDecision.Choice.Icon`
/// names which): allowing once a tick, allowing for the conversation or always a tick in a circle
/// (two ticks overlapped read as a W at this size, 2026-11-30), and so on.
enum ChoiceSymbols {
    static let allow = "checkmark"
    static let allowAll = "checkmark.circle"
    static let deny = "xmark"
    static let denyAll = "nosign"
    static let edits = "pencil"
    static let asks = "bubble.left"
    /// What it does is checked first, by the agent itself.
    static let judges = "checkmark.shield"
    static let open = "lock.open"
    static let password = "key"
    static let later = "clock"
}
