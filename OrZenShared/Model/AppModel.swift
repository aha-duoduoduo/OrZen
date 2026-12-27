import CryptoKit
import Foundation
import Observation
import OrZenKit

enum Selection: Hashable, Codable {
    case new
    case conversation(host: String, id: String)
}

struct Draft: Codable, Equatable {
    var host = ""
    var agent: String?
    var model: String?
    var effort: String?
    var fast: Bool?
    /// Chosen for the next conversation alone, and not kept: it otherwise starts in its Harness's
    /// default (`AgentInfo.defaultPermission`).
    var permissionMode: String?
    var cwd: String?

    private enum CodingKeys: String, CodingKey { case host, agent, model, effort, fast, cwd }

    /// As it stands for `agent`, the one starting it: the model, effort and modes were chosen for
    /// the draft's own agent, so another standing in for it, on a machine without it, starts from
    /// its own defaults rather than with a model it does not have.
    func fitted(to agent: String) -> Draft {
        guard let chosen = self.agent, chosen != agent else { return self }
        var fitted = self
        fitted.agent = agent
        fitted.model = nil
        fitted.effort = nil
        fitted.fast = nil
        fitted.permissionMode = nil
        return fitted
    }
}

struct MessageTarget: Equatable {
    var host: String
    var conversationId: String
    var turnId: String
    var text: String
    var attachments: [AttachmentRef]
}

struct ProjectChoice: Codable, Equatable {
    var agent: String
    var model: String?
    var effort: String?
    var usedAt: Date
}

@MainActor @Observable
final class AppModel {
    @ObservationIgnored private var asking: Set<String> = []
    private(set) var hosts: [HostModel] = []
    private(set) var machines: [MachineRecord] = []
    @ObservationIgnored private var hostHooks: [(HostModel) -> Void] = []
    var selection: Selection = .new { didSet { selectionChanged(from: oldValue) } }
    var alsoShown: Set<Selection> = [] { didSet { if alsoShown != oldValue { alsoShownChanged() } } }
    @ObservationIgnored private var merging = false
    private(set) var ownerChanges = 0
    /// The system does not let OrZen notify: what is worth telling you cannot reach you.
    var notificationsBlocked = false
    var draft = Draft() { didSet { save(draft, "draft") } }
    var editing: MessageTarget?
    /// A failed turn just retried successfully, for the composer to drop any unedited copy left in it.
    var retriedMessage: RetriedMessage?
    /// What the device does besides when the selection changes: the Mac saves it, after the
    /// frame that shows it, and lets the rows picked in its sidebar go.
    @ObservationIgnored var onSelectionChange: (() -> Void)?
    @ObservationIgnored let asides = AsideMemory()
    var groupChoices: [String: Bool] = [:] { didSet { save(groupChoices, "groups") } }
    var locating: ProjectRef?
    var unfolded: Set<String> = [] { didSet { save(unfolded, "unfolded") } }
    var listOrder = ListOrder.projects { didSet { save(listOrder, "listOrder") } }
    var listScope: String? {
        get { hosts.count > 1 && chosenScope.flatMap { host($0) } != nil ? chosenScope : nil }
        set {
            chosenScope = newValue
            UserDefaults.standard.set(newValue, forKey: "orzen.listScope")
        }
    }
    private var chosenScope = UserDefaults.standard.string(forKey: "orzen.listScope")
    var listedHosts: [HostModel] { listScope.flatMap { host($0) }.map { [$0] } ?? hosts }
    @ObservationIgnored private var projectChoices: [String: ProjectChoice] = [:] { didSet { save(projectChoices, "projectChoices") } }
    var lastError: String?
    let hadMachines: Bool

    init(own: HostModel? = nil) {
        Perf.log.info("app init \(Perf.sinceLaunch() * 1000, format: .fixed(precision: 0)) ms after launch")
        Tunnel.install()
        HostTrust.owners = { await MainActor.run { Owner.keys.map(\.publicKey) } }
        Owner.certifyHere()
        // The Mac's own Host is among the owner's machines the synced list keeps, for the other
        // devices: it is not one of this Mac's others, and one taken for it before is dropped.
        let ownHostId = own == nil ? nil : UserDefaults.standard.string(forKey: Self.ownHostKey)
        let kept = MachineStore.load().filter { ownHostId == nil || $0.hostId != ownHostId }
        hadMachines = !kept.isEmpty
        machines = kept
        for owned in Owner.machines where MachineStore.addsOwned && owned.hostId != ownHostId && !machines.contains(where: { $0.hostId == owned.hostId }) && !Owner.revokingHosts.contains(owned.hostId) {
            machines.append(MachineRecord(owned))
        }
        MachineStore.save(machines)
        hosts = (own.map { [$0] } ?? []) + machines.map(Self.host)
        for host in hosts { watch(host) }
        draft = load("draft") ?? Draft()
        if host(draft.host) == nil, let first = hosts.first { draft.host = first.id }
        groupChoices = load("groups") ?? [:]
        unfolded = load("unfolded") ?? []
        listOrder = load("listOrder") ?? .projects
        projectChoices = load("projectChoices") ?? [:]
        #if os(macOS)
        selection = load("selection") ?? .new
        #endif
        forEachHost { [weak self] host in
            host.onConversationChanged = { [weak self] id in
                guard let self else { return }
                if self.alsoShown.contains(.conversation(host: host.id, id: id)), host.conversations[id] != nil, Device.isActive { host.markRead(id) }
                guard case .conversation(host.id, id) = self.selection else { return }
                if host.conversations[id] == nil { self.selection = .new } else { self.markRead() }
            }
            host.onFailure = { [weak self] in self?.lastError = $0 }
            host.onMachines = { [weak self, weak host] state in
                guard let self, let host, self.hosts.contains(where: { $0 === host }) else { return }
                if let own, host === own { self.ownHost(state.hostId) }
                self.learnMachines(state)
                self.learnRoutes(of: state.hostId) { $0.learn(told: state.routes, via: host.isConnected ? host.connection.url : nil) }
                // One not enrolled yet cannot verify a revocation: it is told once enrolled.
                if state.enrolled { self.passOnRevokedHosts(to: host, state) }
                if !state.enrolled, let key = Owner.key { Task { await self.enroll(host, state, with: key) } }
                self.mergeOwners()
            }
            host.onInstalls = { [weak self, weak host] in
                guard let self, let host, self.hosts.contains(where: { $0 === host }) else { return }
                Task { await self.addInstalled(from: host) }
            }
            host.onTransferred = { [weak self] id, machine in
                guard let self, case .conversation(host.id, id) = self.selection, let there = self.host(hostId: machine) else { return }
                self.selection = .conversation(host: there.id, id: id)
            }
        }
    }

    private static func host(_ record: MachineRecord) -> HostModel {
        let id = record.id
        let membership = Owner.joinedDeviceID
        let account = MachineStore.tokenAccount(id, membership: membership)
        let host = HostModel(id: id, name: record.name, routes: record.urls, hostId: record.hostId, token: { MachineStore.token(for: account) }, renew: {
            guard Owner.joinedDeviceID == membership else { throw CancellationError() }
            let routes = MachineStore.load().first { $0.id == id }?.lastReachedFirst ?? record.urls
            let opened = try await DeviceSession.open(routes: routes, hostId: record.hostId)
            guard Owner.joinedDeviceID == membership else { throw CancellationError() }
            Keychain.machines.write(opened.token, for: account)
            return opened.token
        })
        return host
    }

    private func watch(_ host: HostModel) {
        host.onTunnelRoute = { [weak self, weak host] route in
            guard let self, let host, self.hosts.contains(where: { $0 === host }) else { return }
            self.learnRoutes(of: host.id) { $0.learn(tunnel: route) }
        }
        host.onName = { [weak self, weak host] name in
            guard let self, let host, self.hosts.contains(where: { $0 === host }) else { return }
            let id = host.id
            guard let index = self.machines.firstIndex(where: { $0.id == id }), self.machines[index].name != name else { return }
            self.machines[index].name = name
            MachineStore.save(self.machines)
        }
    }

    nonisolated static let ownHostKey = "orzen.ownHostId"

    private func ownHost(_ hostId: String) {
        if UserDefaults.standard.string(forKey: Self.ownHostKey) != hostId { UserDefaults.standard.set(hostId, forKey: Self.ownHostKey) }
        for record in machines where record.hostId == hostId { removeMachine(record.id, forgetting: false) }
    }

    private func learnMachines(_ state: MachineState) {
        let removed = Set(state.revoked ?? []).union(Owner.revokingHosts)
        for record in machines where record.hostId.map(removed.contains) == true { removeMachine(record.id) }
        Owner.learn(state.owned.filter { !removed.contains($0.hostId) }, owner: state.owner)
        let here = Set(hosts.compactMap { $0.connection.hello?.host.id } + machines.compactMap(\.hostId))
        for owned in state.owned where MachineStore.addsOwned && !here.contains(owned.hostId) && !removed.contains(owned.hostId) && !owned.routes.isEmpty {
            adopt(MachineRecord(owned))
        }
    }

    private func enroll(_ host: HostModel, _ state: MachineState, with key: Curve25519.Signing.PrivateKey) async {
        do {
            let now = ISO8601DateFormatter().string(from: .now)
            let certificate = try Owner.signed(["hostId": state.hostId, "name": state.name, "key": state.key, "issuedAt": now], with: key)
            let machines: [JSONValue] = Owner.machines.map {
                .object(["hostId": .string($0.hostId), "name": .string($0.name), "routes": .array($0.routes.map(JSONValue.string)), "updatedAt": .string($0.updatedAt)])
            }
            let enrolled: MachineState = try await host.request("machines.enroll", ["owner": .string(Owner.publicKey(of: key)), "certificate": certificate, "machines": .array(machines)])
            learnMachines(enrolled)
            passOnRevokedHosts(to: host, enrolled)
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func adopt(_ record: MachineRecord) {
        machines.append(record)
        MachineStore.save(machines)
        let host = Self.host(record)
        watch(host)
        for hook in hostHooks { hook(host) }
        hosts.append(host)
        if self.host(draft.host) == nil { draft.host = host.id }
        host.start()
    }

    func replaceMembership(previous: String?, revocation: JSONValue?) {
        let former = hosts
        MachineStore.clear(previous, machines: machines)
        hosts = []
        machines = []
        editing = nil
        selection = .new
        alsoShown = []
        draft = Draft()
        listScope = nil
        ownerArrived()
        Self.closePreviousHosts(former, revocation: revocation)
    }

    func ownerArrived() {
        Owner.certifyHere()
        // Machines that answered before the key came enroll with it now.
        for host in hosts where host.isConnected {
            host.readMachines()
            Task { await addInstalled(from: host) }
        }
        ownerChanges += 1
        let here = Set(machines.compactMap(\.hostId)).union(Owner.revokingHosts)
        for owned in Owner.keys.flatMap({ Owner.machines(of: $0.id) }) where MachineStore.addsOwned && !here.contains(owned.hostId) && !owned.routes.isEmpty {
            adopt(MachineRecord(owned))
        }
        mergeOwners()
    }

    func mergeOwners() {
        let keys = Owner.keys
        guard keys.count > 1, let kept = Owner.current, !merging else { return }
        merging = true
        let directory: [JSONValue] = keys.flatMap { Owner.machines(of: $0.id) }.map {
            .object(["hostId": .string($0.hostId), "name": .string($0.name), "routes": .array($0.routes.map(JSONValue.string)), "updatedAt": .string($0.updatedAt)])
        }
        Task {
            defer { merging = false }
            for other in keys where other.id != kept.id {
                let theirs = Set(Owner.machines(of: other.id).map(\.hostId))
                guard let handover = try? Owner.handover(of: other, to: kept) else { continue }
                var taken = theirs.isEmpty
                for host in hosts where host.isConnected {
                    guard let state: MachineState = try? await host.request("machines.handover", ["handover": handover, "machines": .array(directory)]) else { continue }
                    if theirs.contains(state.hostId) { taken = true }
                }
                if taken {
                    Owner.retire(other)
                    ownerChanges += 1
                }
            }
        }
    }

    func forEachHost(_ hook: @escaping (HostModel) -> Void) {
        hostHooks.append(hook)
        for host in hosts { hook(host) }
    }

    func learnRoutes(of hostId: String, _ change: (inout MachineRecord) -> Bool) {
        guard let index = machines.firstIndex(where: { $0.hostId == hostId || $0.id == hostId }), change(&machines[index]) else { return }
        MachineStore.save(machines)
        host(machines[index].id)?.connection.learn(routes: machines[index].urls)
    }

    func addMachine(name: String, routes: [String], token: String, hostId: String) {
        Owner.revokedHost(hostId)
        if let index = machines.firstIndex(where: { $0.hostId == hostId }) {
            var record = machines[index]
            record.routes = Array(NSOrderedSet(array: routes + record.routes)) as? [String] ?? routes
            machines[index] = record
            MachineStore.save(machines)
            Keychain.machines.write(token, for: MachineStore.tokenAccount(record.id, membership: Owner.joinedDeviceID))
            host(record.id)?.paired(token: token, routes: record.urls)
            return
        }
        Keychain.machines.write(token, for: MachineStore.tokenAccount(hostId, membership: Owner.joinedDeviceID))
        adopt(MachineRecord(id: hostId, hostId: hostId, name: name, routes: routes, told: []))
    }

    /// Machines a command from this host's settings installed and no app added yet (`machines.installs`):
    /// one with the owner's key adds them, so they join the owner's devices with no panel open, as
    /// when an agent runs the command on a cloud machine.
    func addInstalled(from host: HostModel) async {
        guard Owner.key != nil, host.offers("machines.installs"), asking.insert(host.id).inserted else { return }
        defer { asking.remove(host.id) }
        // Asked again every 30 s while one waits: the new machine may not answer for a while, and
        // the host keeps it for a day. It is no longer listed once it is among the owner's machines.
        while host.isConnected, hosts.contains(where: { $0 === host }) {
            guard let list: InstalledMachines = try? await host.request("machines.installs") else { return }
            let waiting = list.installs.filter { joined in !machines.contains { $0.hostId == joined.hostId } }
            if waiting.isEmpty { return }
            for joined in waiting {
                let token = joined.token
                guard let hello = try? await HostConnection(routes: joined.routes.compactMap(Route.url), clientName: Device.clientName, token: { token }).connectOnce(),
                      hello.host.id == joined.hostId else { continue }
                addMachine(name: hello.host.name, routes: joined.routes, token: token, hostId: joined.hostId)
            }
            try? await Task.sleep(for: .seconds(30))
        }
    }

    func orderMachines(_ ids: [String]) {
        let place = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($1, $0) })
        machines.sort { (place[$0.id] ?? -1) < (place[$1.id] ?? -1) }
        hosts.sort { (place[$0.id] ?? -1) < (place[$1.id] ?? -1) }
        MachineStore.save(machines)
    }

    func renameMachine(_ id: String, to next: String) async throws {
        let name = next.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let host = host(id), host.name != name else { return }
        try await host.rename(name)
    }

    /// Takes a host out of the owner's devices: every host reached is told and passes it on (with
    /// none but itself, the next to connect), and every client drops it as it next hears from a host.
    /// The conversations on it stay there.
    func removeHost(_ id: String) async {
        guard let host = host(id) else { return }
        if let hostId = host.connection.hello?.host.id ?? machines.first(where: { $0.id == id })?.hostId, Owner.key != nil {
            Owner.revokingHost(hostId)
            let taken = (try? await revoke(hostId, at: [host] + hosts.filter { $0 !== host })) ?? []
            if taken.contains(where: { $0 !== host }) { Owner.revokedHost(hostId) }
        }
        removeMachine(id)
    }

    func removeMachine(_ id: String, forgetting: Bool = true) {
        guard machines.contains(where: { $0.id == id }), let host = host(id) else { return }
        if case .conversation(id, _) = selection { selection = .new }
        host.stop()
        hosts.removeAll { $0.id == id }
        if draft.host == id { draft.host = hosts.first?.id ?? ""; draft.cwd = nil }
        if forgetting, let hostId = machines.first(where: { $0.id == id })?.hostId { Owner.forget(hostId) }
        machines.removeAll { $0.id == id }
        MachineStore.save(machines)
        Keychain.machines.remove(MachineStore.tokenAccount(id, membership: Owner.joinedDeviceID))
        #if os(iOS)
        PushSealKey.renew()
        for host in hosts where host.isConnected { host.followPush() }
        #endif
    }

    func start() {
        Perf.log.info("app start \(Perf.sinceLaunch() * 1000, format: .fixed(precision: 0)) ms after launch")
        for host in hosts { host.start() }
        selectionChanged(from: nil)
        for host in hosts { host.preload(host.sidebar.recent.prefix(6).map(\.id)) }
    }

    func finishLoading() {
        for host in hosts { host.finishLoading() }
    }

    func host(_ key: String) -> HostModel? { hosts.first { $0.id == key } }

    var machineRequests: [(host: HostModel, item: Item)] {
        hosts.flatMap { host in host.machineRequests.map { (host, $0) } }.sorted { $0.item.createdAt < $1.item.createdAt }
    }

    func host(hostId: String) -> HostModel? { hosts.first { $0.connection.hostId == hostId } }

    /// Opens a conversation chosen in the list. One with an answer that ended since it was last
    /// read opens where that answer starts, as a notice of it does; any other, where it was left.
    /// One never read anywhere opens where it was left too: from no reading, the first answer of
    /// all would be the one gone to.
    func open(host: HostModel, id: String) {
        if let conversation = host.conversations[id], conversation.isUnread, let readAt = conversation.readAt { host.open(id).readFrom(readAt) }
        selection = .conversation(host: host.id, id: id)
    }

    func open(_ target: Selection) {
        if case .conversation(let key, let id) = target, let host = host(key) { open(host: host, id: id) } else { selection = target }
    }

    func openNoticed(host: HostModel, id: String, ended: Bool) {
        let model = host.open(id)
        model.openedByNotice = true
        if ended { model.readFrom(host.conversations[id]?.readAt) }
        selection = .conversation(host: host.id, id: id)
    }

    func openNoticed(_ route: NotificationRoute) {
        guard let host = host(hostId: route.hostId) else { return }
        openNoticed(host: host, id: route.conversationId, ended: route.kind == "turn.ended")
    }

    func place(of conversation: Conversation, on host: HostModel) -> String {
        "\(host.placeName(conversation.isProject ? conversation.projectPath : nil)) · \(host.name)"
    }

    func saveSelection() { save(selection, "selection") }

    var current: (host: HostModel, conversation: Conversation?, id: String)? {
        guard case .conversation(let key, let id) = selection, let host = host(key) else { return nil }
        return (host, host.conversations[id], id)
    }

    private func selectionChanged(from old: Selection?) {
        onSelectionChange?()
        keptUnread = nil
        if let current, let conversation = current.conversation {
            let group = SidebarModel.groupId(host: current.host.id, conversation)
            if groupChoices[group] == false { groupChoices[group] = nil }
        }
        if case .conversation(let key, _) = old, key != current?.host.id { host(key)?.show(nil) }
        if case .conversation(let key, let id) = selection { host(key)?.show(id) } else {
            for host in hosts { host.show(nil) }
        }
        markRead()
    }

    private func alsoShownChanged() {
        for host in hosts {
            var ids = Set<String>()
            for case .conversation(host.id, let id) in alsoShown { ids.insert(id) }
            host.showPages(ids)
            if Device.isActive { for id in ids where host.conversations[id]?.isUnread == true { host.markRead(id) } }
        }
    }

    func markRead() {
        guard Device.isActive else { return }
        for case .conversation(let key, let id) in alsoShown where host(key)?.conversations[id]?.isUnread == true { host(key)?.markRead(id) }
        guard let current else { return }
        if let kept = keptUnread, kept.id == current.id, kept.activityAt == current.conversation?.activityAt { return }
        keptUnread = nil
        current.host.markRead(current.id)
    }

    @ObservationIgnored private var keptUnread: (id: String, activityAt: String)?

    func markUnread(host: HostModel, id: String) {
        if case .conversation(host.id, id) = selection, let activityAt = host.conversations[id]?.activityAt { keptUnread = (id, activityAt) }
        host.setRead(id, false)
    }

    /// Counts the new conversations begun, so a choice made for one is not taken for the next.
    @ObservationIgnored private(set) var draftsBegun = 0

    func newConversation(host key: String? = nil, cwd: String?? = nil) {
        draftsBegun += 1
        if let key { draft.host = key }
        settingsBeforeProject = nil
        applyDefaults()
        if let cwd { choosePlace(cwd) } else if let place = draft.cwd { choosePlace(place) }
        selection = .new
    }

    func startingChoice(for agent: String, on host: HostModel) -> (model: String?, effort: String?) {
        let info = host.agent(agent)
        let chosen = host.newConversationDefaults.agents[agent]
        let model = chosen?.model.flatMap { id in info?.model(id) != nil ? id : nil }
        return (model, chosen?.effort)
    }

    private func applyDefaults() {
        guard let host = host(draft.host) ?? hosts.first else { return }
        let chosen = host.newConversationDefaults.agent.flatMap { host.agent($0)?.available == true ? $0 : nil }
        guard let agent = chosen ?? draftAgent(on: host)?.id else { return }
        let start = startingChoice(for: agent, on: host)
        draft.agent = agent
        draft.model = start.model
        draft.effort = start.effort
        draft.fast = nil
        draft.permissionMode = nil
    }

    func choosePlace(_ cwd: String?) {
        draft.cwd = cwd
        if let cwd, let choice = projectChoices["\(draft.host)|\(cwd)"], host(draft.host)?.agent(choice.agent)?.available == true {
            if settingsBeforeProject == nil {
                settingsBeforeProject = (draft.agent, draft.model, draft.effort)
            }
            draft.agent = choice.agent
            draft.model = choice.model
            draft.effort = choice.effort
        } else if let before = settingsBeforeProject {
            (draft.agent, draft.model, draft.effort) = before
            settingsBeforeProject = nil
        }
    }

    @ObservationIgnored private var settingsBeforeProject: (agent: String?, model: String?, effort: String?)?

    func remember(_ choice: ProjectChoice, host: String, cwd: String) {
        projectChoices["\(host)|\(cwd)"] = choice
        if projectChoices.count > 200, let oldest = projectChoices.min(by: { $0.value.usedAt < $1.value.usedAt })?.key {
            projectChoices[oldest] = nil
        }
    }

    func draftAgent(on host: HostModel, draft: Draft? = nil) -> AgentInfo? {
        if let id = (draft ?? self.draft).agent, let agent = host.agent(id), agent.available { return agent }
        return host.composerAgents.first { $0.available } ?? host.agents.first { $0.available }
    }

    @discardableResult
    func start(text: String, attachments: [String] = [], open: () -> Bool = { true }, draft: Draft? = nil,
               made: ((HostModel, String) -> Void)? = nil) async -> Bool {
        let page = draft ?? self.draft
        guard let host = host(page.host), let agent = draftAgent(on: host, draft: page) else {
            lastError = String(localized: "这台主机还没有可用的 Agent")
            return false
        }
        let chosen = page.fitted(to: agent.id)
        do {
            let id = try await host.create(text: text, attachments: attachments, agent: agent.id, cwd: chosen.cwd, model: agent.listed(chosen.model),
                                           effort: chosen.effort, fast: chosen.fast == true, permissionMode: chosen.permissionMode)
            if let cwd = chosen.cwd {
                remember(ProjectChoice(agent: agent.id, model: chosen.model, effort: chosen.effort, usedAt: .now),
                         host: host.id, cwd: cwd)
            }
            if self.draft.host == host.id { self.draft.permissionMode = nil }
            made?(host, id)
            if open() { selection = .conversation(host: host.id, id: id) }
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func transfer(host: HostModel, id: String, to target: HostModel, cwd: String, agent: String? = nil) {
        guard let machine = target.connection.hostId else { return }
        Task {
            do {
                try await host.transfer(id, to: machine, cwd: cwd, agent: agent)
                if case .conversation(host.id, id) = selection { selection = .conversation(host: target.id, id: id) }
            } catch {
                lastError = error.localizedDescription
            }
        }
    }

    func move(host: HostModel, id: String, to cwd: String) {
        Task {
            do {
                let failed = try await host.move(id, to: cwd)
                if !failed.isEmpty {
                    lastError = String(localized: "\(failed.map(host.agentName).joined(separator: String(localized: "、"))) 的会话没能一起移过去，下一轮会重新开始")
                }
            } catch {
                lastError = error.localizedDescription
            }
        }
    }

    /// To `target`, the conversation it was written in, even when another opens before it goes;
    /// the open one when not given. Whether it got there.
    @discardableResult
    func send(text: String, attachments: [String] = [], queue: Bool = false, to target: (host: HostModel, id: String)? = nil) async -> Bool {
        guard let target = target ?? current.map({ ($0.host, $0.id) }) else { return false }
        do {
            try await target.host.send(text: text, attachments: attachments, to: target.id, queue: queue)
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func interrupt() {
        guard let current else { return }
        current.host.interrupt(current.id)
    }

    private func save<T: Encodable>(_ value: T, _ key: String) {
        UserDefaults.standard.set(try? JSONEncoder().encode(value), forKey: "orzen.\(key)")
    }

    private func load<T: Decodable>(_ key: String) -> T? {
        guard let data = UserDefaults.standard.data(forKey: "orzen.\(key)") else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}
