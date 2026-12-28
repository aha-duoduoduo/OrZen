import Foundation

public enum RowContent: Sendable, Equatable {
    case user(UserMessage)
    case header(TurnHeader)
    case step(Step)
    case detail(StepDetail)
    case block(MarkdownBlock)
    case summary(Summary)
    case notice(Notice)
    case reverted(RevertedTurns)
    case actions(AnswerActions)
    case fork(ForkMark)
    case space(Blank)
}

public struct Blank: Sendable, Equatable {
    public var start: Int
    public var open: [String]
}

public struct AnswerActions: Sendable, Equatable {
    public var turnId: String
    public var itemId: String
    public var time: String?
    public var translatable = false
    public var translated = false
    public var translating = false
    public var branching = false
    public var last = false
    public var files: Summary?
}

public struct ForkMark: Sendable, Equatable {
    public var conversationId: String
}

public struct RevertedTurns: Sendable, Equatable {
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
    public var faded = false
    public var translate: RowTranslate?

    public var isSource: Bool {
        id.hasPrefix("from:") || id.hasPrefix("exchanges:") || (id.hasPrefix("settings:") && !id.contains("#"))
    }
}

public struct RowTranslate: Sendable, Equatable {
    public var itemId: String
    public var on: Bool
    public var waiting: Bool
}

public struct UserMessage: Sendable, Equatable {
    public var text: String
    public var attachments: [AttachmentRef]
    public var queued: Bool
    public var joined = false
    public var relayed = false
    public var folds: String?
    public var foldMark = true
    public var going = false
}

/// A message of yours edited to start over from, as it shows until the Host's record of it comes;
/// `going` until the Host has taken it.
public struct EditedMessage: Sendable, Equatable {
    public var text: String
    public var attachments: [AttachmentRef]
    public var going = true

    public init(text: String, attachments: [AttachmentRef]) {
        self.text = text; self.attachments = attachments
    }
}

public struct TurnHeader: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case running(since: String?, waitedMs: Double)
        case waiting(workedMs: Double?)
        case queued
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
    public var steps: Int
    public var expanded: Bool
}

public enum StepIcon: String, Sendable, Equatable {
    case command, read, edit, create, delete, search, find, web, link, tool, skill, todo, think, agent, agents, plan
    case allow, deny, ask, cancel, compact, notice, done, clock, file, files, message, image
}

public struct StepCount: Sendable, Equatable {
    public var icon: StepIcon
    public var count: Int
    public var text: String
}

public struct Step: Sendable, Equatable {
    public enum Glyph: Sendable, Equatable { case dot, check, running, failed }
    public var glyph: Glyph
    public var icon: StepIcon = .notice
    public var counts: [StepCount] = []
    public var more = 0
    /// Steps that failed among them.
    public var failed = 0
    /// Said quietly after the object: a tool's main argument, a skill's request, a file's folder.
    public var note = ""
    public var diffTurn: String?
    public var diffPath: String?
    public var verb: String
    public var what: String
    public var monospace: Bool
    public var after: String
    public var added = 0
    public var removed = 0
    public var answered = false
    public var depth = 0
    public var opens = false
    public var opened = false
    public var opensWhenCut = false
    public var key: String?
    public var members: [String] = []
    public var link: String?
    public var linkMachine: String?

    public init(glyph: Glyph, icon: StepIcon = .notice, verb: String = "", what: String, monospace: Bool = false, after: String = "") {
        self.glyph = glyph; self.icon = icon; self.verb = verb; self.what = what; self.monospace = monospace; self.after = after
    }
}

public struct Summary: Sendable, Equatable {
    public enum Icon: Sendable, Equatable { case agents, files, file }
    public var icon: Icon
    public var running: Bool
    public var text: String
    public var detail: String
    public var added = 0
    public var removed = 0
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
    public var placeholder: String? = nil
}

extension Item {
    public var isAgentRequest: Bool { kind == "request" && data["choices"] == nil }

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

public struct RequestChoice: Sendable, Equatable {
    public var id: String
    public var label: String
    public var style: String?
    public var password: Bool
}

public struct RequestCard: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case permission(title: String, body: String, why: String, monospace: Bool, allowForSession: [String]?, diff: String)
        case plan
        case choices(title: String, body: String)
    }
    public var itemId: String
    public var kind: Kind
    public var choices: [RequestChoice] = []
    public var imageMethod: String?
    public var imageParams: [String: JSONValue] = [:]
    public var note = ""
    public var passwordRejected = false
}

public struct Notice: Sendable, Equatable {
    public enum Tone: Sendable, Equatable { case failure, info }
    public var tone: Tone
    public var text: String
    public var detail: String?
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
