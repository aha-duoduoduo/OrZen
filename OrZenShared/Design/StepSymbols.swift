import OrZenKit

/// The pictures of the transcript's steps: the system's symbols, one for each kind of call, so a
/// line says what it did before its words are read. Names only, so the Live Activity's extension
/// takes the same ones (`StepSymbolDrawing.swift` draws them in the apps, at medium weight).
enum StepSymbols {
    static func name(_ icon: StepIcon) -> String {
        switch icon {
        case .command: "terminal"
        case .read: "doc"
        case .edit: "pencil"
        case .create: "doc.badge.plus"
        case .delete: "trash"
        case .search: "magnifyingglass"
        case .find: "doc.text.magnifyingglass"
        case .web: "globe"
        case .link: "link"
        case .tool: "powerplug"
        case .skill: "book.closed"
        case .todo: "checklist"
        case .think: "sparkles"
        case .agent: "person"
        case .agents: "person.2"
        case .plan: "list.bullet.rectangle"
        case .allow: "checkmark.shield"
        case .deny: "xmark.shield"
        case .ask: "questionmark.bubble"
        case .cancel: "shield.slash"
        case .compact: "arrow.down.right.and.arrow.up.left"
        case .notice: "info.circle"
        case .done: "checkmark"
        case .clock: "clock"
        case .file: "doc"
        case .files: "doc.on.doc"
        case .message: "arrowshape.turn.up.right"
        case .image: "photo"
        }
    }

    static let copy = "square.on.square"
    static let copied = "checkmark"
    static let help = "questionmark.circle"
    static let chosen = "checkmark"
    static let branch = "arrow.triangle.branch"
    static let listMenu = "line.3.horizontal"
    static let settings = "gear"
    /// A new conversation, anywhere one is started (the bars, a project's row): a plus, as before
    /// 2026-11-29 (the user's, 2026-11-30).
    static let newConversation = "plus"
    static let chooseFolder = "folder.badge.plus"
    static let parentFolder = "arrow.turn.left.up"
    static let stop = "stop.fill"
    static let allMachines = "rectangle.stack"
    static let machines = "xserve"
    static let markRead = "envelope.open"
    static let aside = "bubble.left.and.text.bubble.right"
    static let openInMain = "arrow.up.left.and.arrow.down.right"
    static let openOutside = "arrow.up.forward.square"
    static let reorder = "arrow.up.and.down"
    /// After how many of a line's steps failed.
    static let failed = "xmark.circle"
}
