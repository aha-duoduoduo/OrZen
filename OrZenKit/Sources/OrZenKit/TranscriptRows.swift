import Foundation

/// What a transcript row shows. Rows are small and self-contained so a list view can reuse cells
/// and cache each row's height by id.
public enum RowContent: Sendable, Equatable {
    case user(UserMessage)
    case header(TurnHeader)
    case step(Step)
    /// What an opened step did: its output, its changes, its full text.
    case detail(StepDetail)
    case block(MarkdownBlock)
    case summary(Summary)
    case notice(Notice)
    /// Turns that were rewound, folded into one line; opened, they follow it, faded.
    case reverted(RevertedTurns)
    /// Under an answer: copy it, branch from it, translate it, and when it came.
    case actions(AnswerActions)
    /// Where a branched conversation left the one it came from.
    case fork(ForkMark)
    /// A section not held, by its start: blank, as high as its rows.
    case space(Blank)
}

public struct Blank: Sendable, Equatable {
    /// Where its section starts.
    public var start: Int
    /// The turns with a part in it whose work is in sight.
    public var open: [String]
}

public struct AnswerActions: Sendable, Equatable {
    public var turnId: String
    /// The answer's item.
    public var itemId: String
    /// When it came, as the Host writes times.
    public var time: String?
    /// Mostly English: it can be put into Chinese.
    public var translatable = false
    /// Shown in Chinese now.
    public var translated = false
    /// Being put into Chinese.
    public var translating = false
    /// A new conversation being branched from its turn.
    public var branching = false
    /// The conversation's last answer, whose actions stay in sight on the Mac.
    public var last = false
    /// What the turn changed, on the same line at its start.
    public var files: Summary?
}

public struct ForkMark: Sendable, Equatable {
    /// The conversation it came from.
    public var conversationId: String
}

public struct RevertedTurns: Sendable, Equatable {
    /// The id the line toggles by, in `toggled`.
    public var key: String
    public var count: Int
    public var expanded: Bool
}

/// Space above a row, named by what it separates; each app turns it into points from its reading
/// line height.
public enum RowGap: Sendable, Equatable {
    case none, exchange, turn, item, section, afterHeader, stepsEdge, step
}

public struct TranscriptRow: Identifiable, Sendable, Equatable {
    public var id: String
    public var gap: RowGap
    public var content: RowContent
    public var turnId: String?
    /// Part of a rewound turn: shown faded, and nothing continues from it.
    public var faded = false
    /// The last block of what the agent said in English while it worked: a translate button at
    /// its last line's end.
    public var translate: RowTranslate?

    /// The line saying where a message the user did not type came from, which opens it; or one in
    /// its look saying who changed what the conversation runs on, which opens only when cut short.
    public var isSource: Bool {
        id.hasPrefix("from:") || id.hasPrefix("exchanges:") || (id.hasPrefix("settings:") && !id.contains("#"))
    }
}

public struct RowTranslate: Sendable, Equatable {
    public var itemId: String
    /// Shown in Chinese now.
    public var on: Bool
    public var waiting: Bool
}

public struct UserMessage: Sendable, Equatable {
    public var text: String
    public var attachments: [AttachmentRef]
    public var queued: Bool
    /// Sent while its turn ran, into it: going back goes back over the whole turn, its own
    /// message too, so it is not a place to start over from.
    public var joined = false
    /// Not typed by you: another conversation's, a subagent's, the Host's or an extension's. It
    /// shows on the left under the line that says where it came from, folded to its first lines.
    public var relayed = false
    /// One of several opened from one line (by the first's id): folding it folds them all.
    public var folds: String?
    /// The mark after its last word that folds it: of several, the last one's alone.
    public var foldMark = true
}

public struct TurnHeader: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        /// `waitedMs` is the time it stood waiting for your answers, left out of its clock.
        case running(since: String?, waitedMs: Double)
        /// Running, but standing still until you answer the card under it: `workedMs` is how long
        /// it worked before it stopped to ask.
        case waiting(workedMs: Double?)
        case queued
        /// Ended, finished or stopped: how long it worked. A stop is said where the answer
        /// stopped, after it, not above it.
        case done(durationMs: Double?)
        case failed
    }
    public var turnId: String
    public var agent: String
    public var model: String?
    /// The agent or model differs from the turn before: the line names them. Otherwise the
    /// composer already shows them.
    public var showsAgent = false
    public var phase: Phase
    /// What the fold holds: the steps, what the agent said before its answer, and the messages you
    /// sent while it worked.
    public var steps: Int
    public var expanded: Bool
}

/// What kind of call a step is, drawn as its icon before its line: each app picks the picture.
public enum StepIcon: String, Sendable, Equatable {
    case command, read, edit, create, delete, search, find, web, link, tool, skill, todo, think, agent, agents, plan
    case allow, deny, ask, cancel, compact, notice, done, clock, file, files, message, image
}

/// One kind of call in a line of several: its icon, how many, and that number said with its unit.
public struct StepCount: Sendable, Equatable {
    public var icon: StepIcon
    public var count: Int
    public var text: String
}

public struct Step: Sendable, Equatable {
    /// `waiting`: the call stands until you answer the card under it.
    public enum Glyph: Sendable, Equatable { case dot, check, running, failed }
    public var glyph: Glyph
    public var icon: StepIcon = .notice
    /// A line of several steps: each kind with its number, the most first when there are many.
    public var counts: [StepCount] = []
    /// Steps of kinds past the three counted.
    public var more = 0
    /// Steps that failed among them.
    public var failed = 0
    /// Said quietly after the object: a tool's main argument, a skill's request, a file's folder.
    public var note = ""
    /// A changed file of the turn: a click opens its changes.
    public var diffTurn: String?
    public var diffPath: String?
    public var verb: String
    public var what: String
    public var monospace: Bool
    public var after: String
    /// Lines a change added and removed, shown after it in their colors.
    public var added = 0
    public var removed = 0
    /// `after` is what you answered: shown as brightly as the answer's text.
    public var answered = false
    /// Steps inside a subagent sit one level in.
    public var depth = 0
    /// Clicking opens what it did; `opened` while it is open.
    public var opens = false
    public var opened = false
    /// Opens only while its line cuts its text short: shown whole, it has nothing more to show.
    public var opensWhenCut = false
    /// What a click opens when it is not the row's own id: a lone step on its line opens by its
    /// own id; a line of several steps by the line's.
    public var key: String?
    /// The steps a line of several stands for, in order.
    public var members: [String] = []
    /// The conversation a click opens, in place of what it did, and the Host it is on when that is
    /// another machine's.
    public var link: String?
    public var linkMachine: String?

    public init(glyph: Glyph, icon: StepIcon = .notice, verb: String = "", what: String, monospace: Bool = false, after: String = "") {
        self.glyph = glyph; self.icon = icon; self.verb = verb; self.what = what; self.monospace = monospace; self.after = after
    }
}

public struct Summary: Sendable, Equatable {
    /// `file`: one file changed, `files` several.
    public enum Icon: Sendable, Equatable { case agents, files, file }
    public var icon: Icon
    public var running: Bool
    public var text: String
    public var detail: String
    /// Lines the turn's changes added and removed.
    public var added = 0
    public var removed = 0
    /// The id it opens by, in `openedSteps`, when it has a list to show; `opened` while shown.
    public var key: String?
    public var opened = false
}

public struct QuestionOptionModel: Sendable, Equatable { public var label: String; public var detail: String }

public struct QuestionModel: Sendable, Equatable {
    public var id: String
    public var header: String
    public var question: String
    public var options: [QuestionOptionModel]
    public var multiSelect: Bool
    /// What writing in the composer is for, when the asker says, as a sign-in's code.
    public var placeholder: String? = nil
}

extension Item {
    /// An agent's request: a permission, a plan or questions, which words written in the composer
    /// can answer; not an extension's, answered by its own buttons alone.
    public var isAgentRequest: Bool { kind == "request" && data["choices"] == nil }

    /// What a question request asks, in order; nil for any other item, an extension's request with
    /// buttons of its own among them.
    public var questions: [QuestionModel]? {
        guard kind == "request", data["request"]?.string == "question", data["choices"] == nil else { return nil }
        return (data["questions"]?.array ?? []).map { question in
            QuestionModel(id: question["id"]?.string ?? "q1", header: question["header"]?.string ?? "",
                          question: question["question"]?.string ?? "",
                          options: (question["options"]?.array ?? []).map {
                              QuestionOptionModel(label: $0["label"]?.string ?? "", detail: $0["description"]?.string ?? "")
                          },
                          multiSelect: question["multiSelect"]?.bool ?? false, placeholder: question["placeholder"]?.string)
        }
    }
}

/// A button of an extension's request. `password`: it needs the user's password with it.
public struct RequestChoice: Sendable, Equatable {
    public var id: String
    public var label: String
    /// `primary` or `destructive`.
    public var style: String?
    public var password: Bool
}

/// A request as the composer asks it.
public struct RequestCard: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        /// `why` is what the agent says the call is for, when it says.
        /// `diff` is the change an edit would make, `+` and `-` lines, when known.
        /// `allowForSession`: nil when the agent offers no allowing for the conversation; else the
        /// commands it covers, by how they start, empty when the agent does not say.
        case permission(title: String, body: String, why: String, monospace: Bool, allowForSession: [String]?, diff: String)
        /// The plan itself is read above, as an answer is.
        case plan
        /// An extension's: what it asks and its words under it, answered by its own buttons.
        case choices(title: String, body: String)
    }
    public var itemId: String
    public var kind: Kind
    /// An extension's buttons.
    public var choices: [RequestChoice] = []
    /// A picture fetched when shown: a method that answers `{ png: <base64> }`, and its parameters.
    public var imageMethod: String?
    public var imageParams: [String: JSONValue] = [:]
    /// The extension's word beside it, such as why it asks again.
    public var note = ""
    public var passwordRejected = false
}

public struct Notice: Sendable, Equatable {
    public enum Tone: Sendable, Equatable { case failure, info }
    public var tone: Tone
    public var text: String
    public var detail: String?
    /// The failure of the conversation's last turn: it can be sent again.
    public var retry = false
    /// The Host's class of failure, such as `model` for a model that cannot be used.
    public var failureClass: String?
    /// The task that sends this turn on by itself, when a limit lifts or the Host is back: it can
    /// be called off, and sent again by hand meanwhile it would only fail again.
    public var resume: String?

    public init(tone: Tone, text: String, detail: String?) {
        self.tone = tone; self.text = text; self.detail = detail
    }
}
