import Foundation
import Observation
import OrZenVoiceCore

/// Whether the services imported from a link have a newer script there: the text at the link is
/// only compared with the one here, never run or put in use; that stays with the update button.
/// Asked about once a day as the app comes to the front, and whenever settings show the services.
/// A failed check says nothing and leaves what was known.
@MainActor @Observable
final class VoiceUpdateCheck {
    static let shared = VoiceUpdateCheck()

    private static let newerKey = "orzen.voice.updates.newer"
    private static let checkedKey = "orzen.voice.updates.checked"
    private static let day: TimeInterval = 24 * 3600
    /// After a failure, as when the Mac wakes before its network does.
    private static let retry: TimeInterval = 3600

    private var newer = Set(UserDefaults.standard.stringArray(forKey: newerKey) ?? []) {
        didSet { if newer != oldValue { UserDefaults.standard.set(newer.sorted(), forKey: Self.newerKey) } }
    }
    /// Settings list the services only while they are the way to recognize speech: a mark shown
    /// otherwise would lead to nothing.
    private var listed = VoicePreferences.mode == .custom
    @ObservationIgnored private var checked = UserDefaults.standard.dictionary(forKey: checkedKey) as? [String: Date] ?? [:] {
        didSet { UserDefaults.standard.set(checked, forKey: Self.checkedKey) }
    }
    @ObservationIgnored private var tried: [String: Date] = [:]
    @ObservationIgnored private var checking: Set<String> = []

    private init() {}

    var isWaiting: Bool { listed && !newer.isEmpty }

    func hasNewer(_ id: String) -> Bool { newer.contains(id) }

    func modeChanged() { listed = VoicePreferences.mode == .custom }

    func checkDaily() { check(after: Self.day, retry: Self.retry) }

    /// The row that calls it can appear again as the list scrolls.
    func checkNow() { check(after: 5, retry: 5) }

    /// Its script was just fetched and taken in.
    func updated(_ id: String) {
        newer.remove(id)
        checked[id] = Date()
    }

    func removed(_ id: String) {
        newer.remove(id)
        checked[id] = nil
        tried[id] = nil
    }

    private func check(after interval: TimeInterval, retry: TimeInterval) {
        guard listed else { return }
        let now = Date()
        func isPast(_ date: Date?, _ interval: TimeInterval) -> Bool { date.map { now.timeIntervalSince($0) >= interval } ?? true }
        for service in VoicePreferences.custom.services() where service.hasSourceURL {
            let id = service.id
            guard isPast(checked[id], interval), isPast(tried[id], retry), checking.insert(id).inserted else { continue }
            tried[id] = now
            Task(priority: .utility) {
                defer { checking.remove(id) }
                guard let differs = await Self.differs(id, in: VoicePreferences.custom),
                      VoicePreferences.custom.services().contains(where: { $0.id == id }) else { return }
                checked[id] = Date()
                if differs { newer.insert(id) } else { newer.remove(id) }
            }
        }
    }

    /// Nil when it cannot tell: the fetch failed, or the script here was replaced meanwhile.
    @concurrent private nonisolated static func differs(_ id: String, in services: VoiceServiceRegistry) async -> Bool? {
        guard let url = services.sourceURL(for: id).flatMap(URL.init(string:)),
              let here = services.latestScript(for: id),
              let there = try? await VoiceScriptFetcher.fetch(url: url, allowLoopbackHTTP: VoiceSettingsModel.allowLoopbackHTTP),
              services.latestScript(for: id) == here else { return nil }
        return Data(there.utf8) != here
    }
}
