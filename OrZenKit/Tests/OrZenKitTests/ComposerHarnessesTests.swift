import Foundation
import Testing
@testable import OrZenKit

struct ComposerHarnessesTests {
    private func agent(_ id: String, available: Bool = true) -> AgentInfo {
        AgentInfo(id: id, name: id, available: available, models: [], permissionModes: [])
    }

    @Test func selectionFollowsHostOrderAndFallsBackToAvailableAgents() {
        let mixed = [
            agent("claude-code"), agent("codex", available: false), agent("pi", available: false),
            agent("antigravity"), agent("opencode"), agent("deepseek")
        ]
        let available = ["claude-code", "antigravity", "opencode", "deepseek"]
        let missingSelections: [[String]?] = [nil, [], ["gone"]]
        for chosen in missingSelections {
            #expect(ComposerHarnesses.shown(in: mixed, chosen: chosen).map(\.id) == available)
        }
        let few = Array(mixed.prefix(5))
        #expect(ComposerHarnesses.shown(in: few, chosen: nil).map(\.id) == ["claude-code", "codex", "antigravity", "opencode"])
        let three = Array(mixed.prefix(3))
        #expect(ComposerHarnesses.shown(in: three, chosen: nil).map(\.id) == ["claude-code", "codex", "pi"])
        #expect(ComposerHarnesses.shown(in: mixed, chosen: ["deepseek", "codex", "opencode"]).map(\.id) == ["codex", "opencode", "deepseek"])
        #expect(ComposerHarnesses.shown(in: mixed, chosen: few.map(\.id)).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])
    }

    @Test func togglingEnforcesBetweenOneAndFourAndDropsRemovedHarnesses() {
        let six = ["claude-code", "codex", "pi", "antigravity", "opencode", "deepseek"].map { agent($0) }
        #expect(ComposerHarnesses.toggled("opencode", on: true, in: six, chosen: nil) == nil, "cannot exceed four")
        #expect(ComposerHarnesses.toggled("opencode", on: false, in: six, chosen: ["opencode"]) == nil, "must keep at least one")

        // A previously chosen harness was uninstalled: its slot frees up when toggling another on.
        let five = six.filter { $0.id != "antigravity" }
        let replaced = ComposerHarnesses.toggled("deepseek", on: true, in: five, chosen: ["claude-code", "codex", "pi", "antigravity"])
        #expect(replaced == ["claude-code", "codex", "pi", "deepseek"])
    }

    @Test func sharedPreferencesCarryComposerHarnesses() throws {
        let json = #"{"projectNames":{},"composerHarnesses":["claude-code","opencode","deepseek"]}"#
        let shared = try JSONDecoder().decode(SharedPreferences.self, from: Data(json.utf8))
        #expect(shared.composerHarnesses == ["claude-code", "opencode", "deepseek"])
        let change = PreferenceChange.set(["composerHarnesses"], list: ["claude-code", "opencode"])
        #expect(change.params["path"] == .array([.string("composerHarnesses")]))
        #expect(change.params["value"] == .array([.string("claude-code"), .string("opencode")]))
    }
}
