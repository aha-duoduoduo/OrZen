import AppKit
import OrZenKit
import SwiftUI

/// The Mac's first start: the opening while the app's own Host
/// is installed, then, without the owner's key, whether this is the owner's first device or joins
/// the others by an invitation (docs/connection.md), then, for a Harness whose desktop app is here
/// without its CLI, the commands that install and sign it in, then the agents found here and UCU, then whether
/// to import the conversations they already keep, then done. It only reads what is installed and never installs an agent; UCU,
/// which OrZen recommends, it installs when asked (`UCUInstall`), and opens once at the end so its
/// own window leads the user through the permissions it needs.
@MainActor @Observable
final class FirstLaunch {
    enum Step: Equatable {
        /// The opening plays and the Host is being installed.
        case opening
        /// The Host could not be installed or reached: why, in a line.
        case failed(String)
        /// No owner's key here: 首次安装 or 加入已有设备组. It goes on by itself when iCloud
        /// Keychain brings the key meanwhile.
        case owner
        /// Joining by an invitation pasted or opened.
        case joining
        /// A Harness's desktop app is here without its CLI: the commands left to run, each done as
        /// soon as it is.
        case setup
        case found
        case importing
        case done
    }

    struct Agent: Decodable, Identifiable {
        let id: String
        let name: String
        let installed: Bool
        /// Null when its adapter cannot tell.
        let signedIn: Bool?
        /// What is left to run in a terminal; nil when nothing is, or it has no desktop app here.
        let setup: AgentSetup?
    }

    private(set) var step = Step.opening
    /// The agents installed here, in the Host's order.
    private(set) var agents: [Agent] = []
    /// The agents the setup step shows, as they are now: those that had something left to run
    /// when it was first asked, done ones included.
    private(set) var settingUp: [Agent] = []
    private var setupIds: [String] = []
    private(set) var ucuInstalled = false
    /// Install UCU on going on; on at first.
    var installUCU = true
    /// Sessions not imported yet, by agent; nil until the Host has counted them.
    private(set) var counts: [String: Int]?
    /// Agents whose sessions could not be read, with why: not the same as having none.
    private(set) var unreadable: [String: String] = [:]
    /// The import of everything chosen: how far it is, nil when skipped.
    private(set) var progress: ImportProgress?
    private(set) var importing = false
    /// Why the import did not start, for 重试.
    private(set) var importFailure: String?
    /// The invitation link pasted.
    var invitation = ""
    /// Taking the invitation; why it failed, in a line.
    private(set) var taking = false
    private(set) var joinFailure: String?

    private let app: AppModel
    /// The conversations are imported, or none will be: the system may ask about notifications now.
    private let settled: () -> Void
    private var host: HostModel { app.hosts[0] }
    /// When the opening started to play: the first `begin`, as the window shows.
    private var began: Date?
    private var ucuInstall: Task<URL?, Never>?
    private var finished = false
    /// The import is over, skipped, or there was nothing to import.
    private var imported = false
    private var settledOnce = false

    init(app: AppModel, settled: @escaping () -> Void) {
        self.app = app
        self.settled = settled
    }

    /// Whether this Mac never finished the first start. The copy of the Host's conversations is no
    /// sign of it: a new Mac writes one within seconds of connecting, while the first start still asks.
    static var isDue: Bool {
        #if ORZEN_TEST_HOOKS
        if UserDefaults.standard.bool(forKey: "OrZenFirstLaunch") { return true }
        #endif
        markEarlierSetup()
        return !UserDefaults.standard.bool(forKey: doneKey)
    }

    /// Once, on the first launch of a version that goes by the mark alone: a Mac that had OrZen
    /// before the first start wrote it down (a copy of the conversations and the owner's key) gets it.
    /// One left in the middle of the first start by an earlier version has no key yet, and asks again.
    private static func markEarlierSetup() {
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: checkedKey) else { return }
        defaults.set(true, forKey: checkedKey)
        let copy = SnapshotStore.folder(LocalHost.key).appendingPathComponent("conversations.bin")
        if FileManager.default.fileExists(atPath: copy.path), Owner.key != nil { defaults.set(true, forKey: doneKey) }
    }

    private static let doneKey = "orzen.firstLaunchDone"
    private static let checkedKey = "orzen.firstLaunchChecked"

    /// Installs the Host, or waits for it, and reads what this Mac has. Called as the opening starts,
    /// and again by 重试.
    func begin() async {
        step = .opening
        if began == nil { began = Date() }
        do {
            try await HostInstall.ensure()
            for _ in 0..<75 where !host.isConnected { try await Task.sleep(for: .milliseconds(200)) }
            let found: Found = try await host.request("agents.detect")
            setupIds = found.agents.filter { $0.setup != nil }.map(\.id)
            take(found)
            ucuInstalled = UCUInstall.installed != nil
            #if ORZEN_TEST_HOOKS
            // `-OrZenNoUCU YES`: the offer to install it, as a Mac without UCU has it; nothing is
            // installed unless into a folder of the test's (`-OrZenUCUFolder`).
            if UserDefaults.standard.bool(forKey: "OrZenNoUCU") { ucuInstalled = false; installUCU = true }
            #endif
        } catch {
            await afterOpening()
            step = .failed(error.localizedDescription)
            return
        }
        countSessions()
        await afterOpening()
        Owner.reload()
        #if ORZEN_TEST_HOOKS
        // `-OrZenAskOwner YES`: the question as a Mac without the key has it, where a test copy has one.
        if UserDefaults.standard.bool(forKey: "OrZenAskOwner") { step = .owner; return }
        #endif
        if Owner.key == nil {
            step = .owner
            watchForKey()
        } else {
            afterOwner()
        }
    }

    /// 首次安装: the owner's key is made here.
    func firstDevice() {
        _ = Owner.makeKey()
        app.ownerArrived()
        afterOwner()
    }

    func askInvitation() {
        joinFailure = nil
        step = .joining
    }

    func backToOwner() { step = .owner }

    /// 加入: the owner's key and machines from the invitation pasted, or opened (`open`).
    func join() {
        guard !taking else { return }
        guard let parsed = Invitation.parse(invitation, scheme: Identity.urlScheme) else {
            joinFailure = String(localized: "这不是有效的 OrZen 邀请链接。")
            return
        }
        taking = true
        joinFailure = nil
        Task {
            defer { taking = false }
            do {
                _ = try await Invite.join(parsed, into: app)
                afterOwner()
            } catch {
                joinFailure = error.localizedDescription
            }
        }
    }

    /// An invitation link opened while the first start asks (sent by AirDrop or Messages); false
    /// when it is not asking.
    func open(_ link: URL) -> Bool {
        guard step == .owner || step == .joining else { return false }
        invitation = link.absoluteString
        step = .joining
        join()
        return true
    }

    /// iCloud Keychain may bring the owner's key while the first start asks: then it goes on.
    private func watchForKey() {
        Task {
            while step == .owner || step == .joining {
                try? await Task.sleep(for: .seconds(2))
                guard !taking, step == .owner || step == .joining else { continue }
                Owner.reload()
                if Owner.key != nil {
                    app.ownerArrived()
                    afterOwner()
                }
            }
        }
    }

    /// The owner is settled: the commands left to run when a Harness's desktop app is here without
    /// its CLI, else what was found.
    private func afterOwner() {
        guard !setupIds.isEmpty else { step = .found; return }
        step = .setup
        Task {
            // Asked again until the step is left, so each comes in done as soon as it is.
            while step == .setup {
                try? await Task.sleep(for: .seconds(2))
                guard step == .setup, let found: Found = try? await host.request("agents.detect") else { continue }
                take(found)
            }
        }
    }

    /// From the setup step: what was found, with what was installed meanwhile.
    func setupOver() {
        step = .found
        countSessions()
    }

    private func take(_ found: Found) {
        agents = found.agents.filter(\.installed)
        settingUp = setupIds.compactMap { id in found.agents.first { $0.id == id } }
    }

    /// From 识别: UCU's install starts when asked, and the import is asked about unless there is
    /// nothing to import.
    func goOn() {
        #if ORZEN_TEST_HOOKS
        // Installed only into a test's own folder (`-OrZenUCUFolder`).
        let offerOnly = UserDefaults.standard.bool(forKey: "OrZenNoUCU") && UserDefaults.standard.string(forKey: "OrZenUCUFolder") == nil
        #else
        let offerOnly = false
        #endif
        if installUCU, !ucuInstalled, ucuInstall == nil, !offerOnly {
            // Installed, the Host puts it into the agents here at once, as it does at each start.
            ucuInstall = Task { [host] in
                guard let placed = await UCUInstall.install() else { return nil }
                let _: JSONValue? = try? await host.request("harness-config.bundle")
                return placed
            }
        }
        let nothing = counts.map { $0.values.reduce(0, +) == 0 } ?? agents.isEmpty
        step = nothing && unreadable.isEmpty ? .done : .importing
        if step == .done { importOver() }
    }

    func skipImport() {
        step = .done
        importOver()
    }

    func importAll() {
        importing = true
        importFailure = nil
        step = .done
        let ids = agents.map { JSONValue.string($0.id) }
        Task {
            do {
                let _: ImportReply = try await host.request("import.all", ["agents": .array(ids)])
            } catch {
                // The step is over all the same: 开始 still asks about notifications and opens UCU.
                importFailure = error.localizedDescription
                importing = false
                importOver()
                return
            }
            defer { importOver() }
            // The Host goes on by itself, after a restart too; the window only follows it.
            while !Task.isCancelled {
                if let reply: ImportReply = try? await host.request("import.progress"), let now = reply.progress {
                    progress = now
                    if !now.running { break }
                }
                try? await Task.sleep(for: .seconds(1))
            }
            // A clean end goes after a moment; what did not come in stays said.
            guard progress?.clean == true else { return }
            try? await Task.sleep(for: .seconds(1))
            withAnimation(.easeOut(duration: 0.4)) { importing = false }
        }
    }

    /// 开始: the first start is over.
    func finish() {
        guard !finished else { return }
        finished = true
        UserDefaults.standard.set(true, forKey: Self.doneKey)
        settleIfOver()
    }

    private func importOver() {
        imported = true
        settleIfOver()
    }

    /// The conversations imported (or none to import) and the main window open: the system asks
    /// about notifications, and UCU, installed by the first start, opens at the same time (or once
    /// its install ends), its own window asking for the permissions it needs.
    private func settleIfOver() {
        guard imported, finished, !settledOnce else { return }
        settledOnce = true
        settled()
        guard let ucuInstall else { return }
        Task {
            guard let placed = await ucuInstall.value else { return }
            #if ORZEN_TEST_HOOKS
            if UserDefaults.standard.string(forKey: "OrZenUCUFolder") != nil {
                Perf.log.info("ucu would open: \(placed.path, privacy: .public)")
                return
            }
            #endif
            UCUInstall.open(placed: placed)
        }
    }

    /// The opening plays out before what follows shows.
    private func afterOpening() async {
        let left = GapLight.length + 0.2 - Date().timeIntervalSince(began ?? Date())
        if left > 0 { try? await Task.sleep(for: .seconds(left)) }
    }

    private var countTask: Task<Void, Never>?

    private func countSessions() {
        countTask?.cancel()
        countTask = nil
        guard !agents.isEmpty else { (counts, unreadable) = ([:], [:]); return }
        // Not known until they come: 继续 meanwhile asks about the import rather than skipping it.
        (counts, unreadable) = (nil, [:])
        let ids = agents.map { JSONValue.string($0.id) }
        countTask = Task {
            do {
                let reply: Counts = try await host.request("import.counts", ["agents": .array(ids)])
                guard !Task.isCancelled else { return }
                counts = reply.counts
                unreadable = Dictionary((reply.unlisted ?? []).map { ($0.agent, $0.error) }, uniquingKeysWith: { first, _ in first })
            } catch {
                guard !Task.isCancelled else { return }
                counts = [:]
                unreadable = Dictionary(agents.map { ($0.id, error.localizedDescription) }, uniquingKeysWith: { first, _ in first })
            }
        }
    }

    private struct Found: Decodable {
        let agents: [Agent]
    }

    private struct Counts: Decodable {
        let counts: [String: Int]
        let unlisted: [Unlisted]?
    }

    struct Unlisted: Decodable { let agent: String; let error: String }

    struct ImportProgress: Decodable {
        let running: Bool
        let total: Int
        let done: Int
        let imported: Int
        let failed: [Unlisted]
        let unlisted: [Unlisted]
        /// Everything listed came in.
        var clean: Bool { !running && failed.isEmpty && unlisted.isEmpty }
    }

    private struct ImportReply: Decodable { let progress: ImportProgress? }
}
