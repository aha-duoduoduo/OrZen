import Foundation
import Testing
@testable import OrZenKit

struct ComposerHarnessesTests {
    private func agent(_ id: String, available: Bool = true) -> AgentInfo {
        AgentInfo(id: id, name: id, available: available, models: [], permissionModes: [])
    }

    @Test func defaultsShowUpToFourPreferringAvailableInHostOrder() {
        let six = ["claude-code", "codex", "pi", "antigravity", "opencode", "deepseek"].map { agent($0) }
        #expect(ComposerHarnesses.shown(in: six, chosen: nil).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])

        let mixed = [
            agent("claude-code", available: true),
            agent("codex", available: false),
            agent("pi", available: false),
            agent("antigravity", available: true),
            agent("opencode", available: true),
            agent("deepseek", available: true)
        ]
        #expect(ComposerHarnesses.shown(in: mixed, chosen: nil).map(\.id) == ["claude-code", "antigravity", "opencode", "deepseek"])

        let fewAvailable = [
            agent("claude-code", available: true),
            agent("codex", available: false),
            agent("pi", available: false),
            agent("antigravity", available: true),
            agent("opencode", available: false)
        ]
        #expect(ComposerHarnesses.shown(in: fewAvailable, chosen: nil).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])

        let three = [agent("claude-code"), agent("codex", available: false), agent("pi")]
        #expect(ComposerHarnesses.shown(in: three, chosen: nil).map(\.id) == ["claude-code", "codex", "pi"])
    }

    @Test func chosenSelectionFollowsHostOrderCapsAtFourAndFallsBackWhenEmpty() {
        let six = ["claude-code", "codex", "pi", "antigravity", "opencode", "deepseek"].map { agent($0) }
        #expect(ComposerHarnesses.shown(in: six, chosen: ["deepseek", "codex", "opencode"]).map(\.id) == ["codex", "opencode", "deepseek"])
        #expect(ComposerHarnesses.shown(in: six, chosen: ["claude-code", "codex", "pi", "antigravity", "opencode"]).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])
        #expect(ComposerHarnesses.shown(in: six, chosen: ["gone-a", "gone-b"]).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])
        #expect(ComposerHarnesses.shown(in: six, chosen: []).map(\.id) == ["claude-code", "codex", "pi", "antigravity"])
    }

    @Test func togglingEnforcesBetweenOneAndFourAndDropsRemovedHarnesses() {
        let six = ["claude-code", "codex", "pi", "antigravity", "opencode", "deepseek"].map { agent($0) }
        #expect(ComposerHarnesses.toggled("opencode", on: true, in: six, chosen: nil) == nil, "cannot exceed four")
        let afterOff = ComposerHarnesses.toggled("pi", on: false, in: six, chosen: nil)
        #expect(afterOff == ["claude-code", "codex", "antigravity"])
        let afterOn = ComposerHarnesses.toggled("opencode", on: true, in: six, chosen: afterOff)
        #expect(afterOn == ["claude-code", "codex", "antigravity", "opencode"])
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
