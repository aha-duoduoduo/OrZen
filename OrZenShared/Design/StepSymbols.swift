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

    /// Copying, wherever it is offered (under an answer, a message's menu, a code block, a
    /// picture): two squares, not the files' pages.
    static let copy = "square.on.square"
    /// Copied: a check in the copy button's place for a moment.
    static let copied = "checkmark"
    /// What a part of a page is for, opened under its title and closed again.
    static let help = "questionmark.circle"
    /// The one chosen in a list of picks, as the new page's places: a check at the row's end.
    static let chosen = "checkmark"
    /// Words chosen in the transcript quoted in the composer: the button after them.
    static let quote = "quote.opening"
    /// A branch: a conversation from one of its turns, a subagent's worktree.
    static let branch = "arrow.triangle.branch"
    /// The list's own button: the phone's at the top of the list, opening its menu.
    static let listMenu = "line.3.horizontal"
    /// 设置: in a menu or a list (the phone's list menu, the settings' 通用 page), the Mac sidebar's top.
    static let settings = "gear"
    /// A new conversation, anywhere one is started (the bars, a project's row): a plus, as before
    /// 2026-11-29 (the user's, 2026-11-30).
    static let newConversation = "plus"
    /// Choosing a folder not in the list: for a new conversation, or to move one to.
    static let chooseFolder = "folder.badge.plus"
    /// Up to the folder that holds this one, in the folder pickers.
    static let parentFolder = "arrow.turn.left.up"
    /// Stopping what runs: a turn (the send button while it runs), a subagent, all of them.
    static let stop = "stop.fill"
    /// Every machine at once, as the list's choice of machines offers; the choice's row shows it
    /// while it is chosen, as it shows a machine's own symbol.
    static let allMachines = "rectangle.stack"
    /// The machines, the computers and servers that run a Host: the Mac settings' page.
    static let machines = "xserve"
    /// A conversation marked read.
    static let markRead = "envelope.open"
    /// A side question: its card, its tile, and wherever one is started (the Mac card row's
    /// button, the phone's menu).
    static let aside = "bubble.left.and.text.bubble.right"
    /// A side question opened in the main area, as a conversation of its own.
    static let openInMain = "arrow.up.left.and.arrow.down.right"
    /// A file or link opened in another app.
    static let openOutside = "arrow.up.forward.square"
    /// Where a row is dragged to change the order.
    static let reorder = "arrow.up.and.down"
    /// After how many of a line's steps failed.
    static let failed = "xmark.circle"
}
