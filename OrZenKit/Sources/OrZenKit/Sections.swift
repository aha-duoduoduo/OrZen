import Foundation

/// About what rows show, as the Host counts it for a section not fetched yet: what its height is
/// told from. A line's width counts two for a Chinese character.
public struct RowShape: Codable, Sendable, Equatable {
    public var messages = 0, messageLines = 0, messageUnits = 0
    public var blocks = 0, lines = 0, units = 0
    public var code = 0, rows = 0, small = 0

    public init() {}

    /// On the wire its numbers in order, what follows the last that is not nothing left out.
    public init(from decoder: Decoder) throws {
        var numbers = try decoder.unkeyedContainer()
        for field in Self.fields where !numbers.isAtEnd { self[keyPath: field] = try numbers.decode(Int.self) }
    }

    public func encode(to encoder: Encoder) throws {
        var numbers = encoder.unkeyedContainer()
        for field in Self.fields { try numbers.encode(self[keyPath: field]) }
    }

    nonisolated(unsafe) private static let fields: [WritableKeyPath<RowShape, Int>] =
        [\.messages, \.messageLines, \.messageUnits, \.blocks, \.lines, \.units, \.code, \.rows, \.small]
}

/// The part a section holds of a turn too long for one (`Host/src/contracts/sections.ts`).
public struct TurnPart: Codable, Sendable, Equatable {
    public var turnId: String
    /// Where its work began, in the part that has it.
    public var started: Int?
    /// Steps and what was said between them, without the items every part comes with.
    public var steps: Int
    /// What its edits changed, as the agent reported them.
    public var paths: [String]
    public var added: Int
    public var removed: Int
    /// Where it last says something that can be the turn's answer.
    public var final: Int?
    /// Where the note stands that it ends on: a turn that says nothing else has it for its answer.
    public var note: Int?
    /// It wrote back to the conversation that asked while it ran.
    public var replied: Bool?
    public var opened: RowShape?
}

/// A stretch of a conversation, whole turns or a part of a long one: the apps hold the sections
/// near the screen, and know of the others only this.
public struct Section: Codable, Sendable, Equatable {
    /// Position of its first item; it goes up to the next one's.
    public var start: Int
    /// The sequence number of the last change in it.
    public var seq: Int
    public var items: Int
    public var turns: Int
    /// Subagents the agent started itself.
    public var agents: Int?
    /// What ran its last turn; `own`, the last that another conversation did not start, when that
    /// is another.
    public var agent: String?
    public var model: String?
    public var own: Runner?

    public struct Runner: Codable, Sendable, Equatable {
        public var agent: String?
        public var model: String?
    }
    /// What it shows with every turn's work folded; `exchange`, of the turns another conversation
    /// started, which a coordinator folds into a line.
    public var shape: RowShape?
    public var exchange: RowShape?
    public var parts: [TurnPart]?
}

/// What changed of a conversation's sections: the first `keep` the app has are as they were.
public struct SectionOutline: Codable, Sendable, Equatable {
    public var epoch: String
    public var seq: Int
    public var keep: Int
    public var sections: [Section]

    public init(epoch: String, seq: Int, keep: Int, sections: [Section]) {
        self.epoch = epoch; self.seq = seq; self.keep = keep; self.sections = sections
    }
}

/// A section's records. `around`: of a turn cut into parts, its items in other sections that every
/// part needs.
public struct SectionContent: Codable, Sendable, Equatable {
    public var start: Int
    public var seq: Int
    public var items: [Item]
    public var turns: [Turn]
    public var around: [Item]

    public init(start: Int, seq: Int, items: [Item], turns: [Turn], around: [Item] = []) {
        self.start = start; self.seq = seq; self.items = items; self.turns = turns; self.around = around
    }
}

/// How a conversation held in part lies: what the rows need to know of what is not held. None of it
/// while all of it is.
public struct HeldLayout: Sendable, Equatable {
    public var spaces: [SectionSpace] = []
    /// The parts not held of turns held in part, in order.
    public var omitted: [String: [OmittedPart]] = [:]
    /// Where the section ends that a turn ends in, for turns not in the last one: what was noted of
    /// it later stands past it.
    public var ends: [String: Int] = [:]

    public init() {}
}

/// Sections next to each other that are not held: blank in the transcript, as high as their rows.
public struct SectionSpace: Sendable, Equatable {
    public struct Blank: Sendable, Equatable {
        public var start: Int
        /// Within this turn, neither its first part nor its last: folded, the turn shows nothing of it.
        public var within: String?
        /// The turns with a part in it.
        public var turns: [String]
    }
    public var sections: [Blank]
    public var end: Int
    /// It lies within one turn, which is held on both sides of it.
    public var inside: String?
    /// What ran the last turn in it, for the header of the one after; `own`, without the turns
    /// another conversation started.
    public var runner: Section.Runner
    public var own: Section.Runner

    public var start: Int { sections[0].start }
}

/// A part of a turn that is not held while another is.
public struct OmittedPart: Sendable, Equatable {
    /// Its section's positions.
    public var start: Int
    public var end: Int
    public var part: TurnPart
    /// The turn begins, or ends, in it.
    public var first: Bool
    public var last: Bool
}
