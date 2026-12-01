import Foundation
import Testing
@testable import OrZenKit

struct LimitsDisplayTests {
    @Test func agentsGoInTheChosenOrderAndTheOthersFollowAsTheyCame() {
        let display = LimitsDisplay(order: ["codex", "antigravity"], hidden: ["claude-code"], at: "2026-11-26T00:00:00Z")
        #expect(display.arranged(["antigravity", "claude-code", "pi", "codex"]) == ["codex", "antigravity", "claude-code", "pi"])
        #expect(!display.shows("claude-code"))
        #expect(LimitsDisplay().arranged(["b", "a"]) == ["b", "a"], "nothing chosen: as they came")
    }

    @Test func theSharedSettingsCarryIt() throws {
        let json = #"{"projectNames":{},"limitsDisplay":{"order":["codex"],"hidden":["pi"],"at":"2026-11-26T01:00:00Z"}}"#
        let shared = try JSONDecoder().decode(SharedPreferences.self, from: Data(json.utf8))
        #expect(shared.limitsDisplay == LimitsDisplay(order: ["codex"], hidden: ["pi"], at: "2026-11-26T01:00:00Z"))
    }
}
