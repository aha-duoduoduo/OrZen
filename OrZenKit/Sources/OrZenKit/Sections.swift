import Foundation

public struct RowShape: Codable, Sendable, Equatable {
    public var messages = 0, messageLines = 0, messageUnits = 0
    public var blocks = 0, lines = 0, units = 0
    public var code = 0, rows = 0, small = 0

    public init() {}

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

public struct TurnPart: Codable, Sendable, Equatable {
    public var turnId: String
    public var started: Int?
    public var steps: Int
    public var paths: [String]
    public var added: Int
    public var removed: Int
    public var final: Int?
    public var note: Int?
    public var replied: Bool?
    public var opened: RowShape?
}

public struct Section: Codable, Sendable, Equatable {
    public var start: Int
    public var seq: Int
    public var items: Int
    public var turns: Int
    public var agents: Int?
    public var agent: String?
    public var model: String?
    public var own: Runner?

    public struct Runner: Codable, Sendable, Equatable {
        public var agent: String?
        public var model: String?
    }
    public var shape: RowShape?
    public var exchange: RowShape?
    public var parts: [TurnPart]?
}

public struct SectionOutline: Codable, Sendable, Equatable {
    public var epoch: String
    public var seq: Int
    public var keep: Int
    public var sections: [Section]

    public init(epoch: String, seq: Int, keep: Int, sections: [Section]) {
        self.epoch = epoch; self.seq = seq; self.keep = keep; self.sections = sections
    }
}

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

public struct HeldLayout: Sendable, Equatable {
    public var spaces: [SectionSpace] = []
    public var omitted: [String: [OmittedPart]] = [:]
    public var ends: [String: Int] = [:]

    public init() {}
}

public struct SectionSpace: Sendable, Equatable {
    public struct Blank: Sendable, Equatable {
        public var start: Int
        public var within: String?
        public var turns: [String]
    }
    public var sections: [Blank]
    public var end: Int
    public var inside: String?
    public var runner: Section.Runner
    public var own: Section.Runner

    public var start: Int { sections[0].start }
}

public struct OmittedPart: Sendable, Equatable {
    public var start: Int
    public var end: Int
    public var part: TurnPart
    public var first: Bool
    public var last: Bool
}
