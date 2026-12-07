import CryptoKit
import Foundation
import Observation
import OrZenKit

enum Selection: Hashable, Codable {
    case new
    case conversation(host: String, id: String)
}

/// The settings of the next new conversation, kept between launches.
struct Draft: Codable, Equatable {
    /// The first machine, until another is chosen.
    var host = ""
    var agent: String?
    var model: String?
    var effort: String?
    /// Fast mode, for a model that has it.
    var fast: Bool?
    /// Chosen for the next conversation alone, and not kept: it otherwise starts in its Harness's
    /// default (`AgentInfo.defaultPermission`).
    var permissionMode: String?
    /// The project folder; `nil` starts a chat without one.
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

/// One of your messages, with what can be done from it.
struct MessageTarget: Equatable {
    var host: String
    var conversationId: String
    var turnId: String
    var text: String
    var attachments: [AttachmentRef]
}

/// What was chosen last for a project on a machine, there or in one of its conversations, to
/// start with again there.
struct ProjectChoice: Codable, Equatable {
    var agent: String
    var model: String?
    var effort: String?
    var usedAt: Date
}

@MainActor @Observable
final class AppModel {
    /// On the Mac, its own Host first, then the owner's other machines; on the phone, the owner's
    /// machines. They come from the list synced across the owner's devices (`Owner.machines`) and
    /// from what each machine tells of the others.
    private(set) var hosts: [HostModel] = []
    private(set) var machines: [MachineRecord] = []
    /// Runs for every machine, those there now and those added later: what hooks into a host.
    @ObservationIgnored private var hostHooks: [(HostModel) -> Void] = []
    var selection: Selection = .new { didSet { selectionChanged(from: oldValue) } }
    /// Conversations on screen besides the selection: the iPad's other pages, in all its windows.
    /// They are watched as it is, read as they change, and tell no banner.
    var alsoShown: Set<Selection> = [] { didSet { if alsoShown != oldValue { alsoShownChanged() } } }
    /// Handing another owner's key over to the one in use (`mergeOwners`).
    @ObservationIgnored private var merging = false
    /// Counts the times the owner's keys changed here (one came by an invitation, two made one):
    /// what shows the machines' enrollment reads it again.
    private(set) var ownerChanges = 0
    /// The system does not let OrZen notify: what is worth telling you cannot reach you.
    var notificationsBlocked = false
    var draft = Draft() { didSet { save(draft, "draft") } }
    /// Your message being edited in the composer, to send in its place.
    var editing: MessageTarget?
    /// What the device does besides when the selection changes: the Mac saves it, after the
    /// frame that shows it, and lets the rows picked in its sidebar go.
    @ObservationIgnored var onSelectionChange: (() -> Void)?
    /// Sidebar groups the user opened or closed; others follow `SidebarModel.isOpen`.
    var groupChoices: [String: Bool] = [:] { didSet { save(groupChoices, "groups") } }
    /// A project found by search, for the list to bring into sight (`locate`); the list clears it.
    var locating: ProjectRef?
    /// Groups showing all their conversations, not just the first ten, kept between launches.
    var unfolded: Set<String> = [] { didSet { save(unfolded, "unfolded") } }
    /// Under their projects, or all of them by time.
    var listOrder = ListOrder.projects { didSet { save(listOrder, "listOrder") } }
    /// Which machine the list shows, nil for all of them: kept across launches, all again once that
    /// machine is gone or is the only one.
    var listScope: String? {
        get { hosts.count > 1 && chosenScope.flatMap { host($0) } != nil ? chosenScope : nil }
        set {
            chosenScope = newValue
            UserDefaults.standard.set(newValue, forKey: "orzen.listScope")
        }
    }
    private var chosenScope = UserDefaults.standard.string(forKey: "orzen.listScope")
    /// The machines the list shows.
    var listedHosts: [HostModel] { listScope.flatMap { host($0) }.map { [$0] } ?? hosts }
    /// Per machine and project folder: a project worked on with Codex starts with Codex again.
    @ObservationIgnored private var projectChoices: [String: ProjectChoice] = [:] { didSet { save(projectChoices, "projectChoices") } }
    var lastError: String?
    /// Whether this device kept machines before this launch: one that did is set up already, one
    /// that did not may have the owner's machines from the synced list alone.
    let hadMachines: Bool

    /// `own`: the machine this device is, first in the list; the Mac's own Host, none on the phone.
    init(own: HostModel? = nil) {
        Perf.log.info("app init \(Perf.sinceLaunch() * 1000, format: .fixed(precision: 0)) ms after launch")
        Tunnel.install()
        Owner.certifyHere()
        // The Mac's own Host is among the owner's machines the synced list keeps, for the other
        // devices: it is not one of this Mac's others, and one taken for it before is dropped.
        let ownHostId = own == nil ? nil : UserDefaults.standard.string(forKey: Self.ownHostKey)
        let kept = MachineStore.load().filter { ownHostId == nil || $0.hostId != ownHostId }
        hadMachines = !kept.isEmpty
        machines = kept
        // Machines the owner's other devices know and this one does not yet.
        // A host taken out here is not one of them, whatever list still has it.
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
        // The Mac reopens the conversation it showed; the phone opens on its list.
        #if os(macOS)
        selection = load("selection") ?? .new
        #endif
        forEachHost { [weak self] host in
            host.onConversationChanged = { [weak self] id in
                guard let self else { return }
                if self.alsoShown.contains(.conversation(host: host.id, id: id)), host.conversations[id] != nil, Device.isActive { host.markRead(id) }
                guard case .conversation(host.id, id) = self.selection else { return }
                // Deleted elsewhere, on another device: the page goes to a new conversation, as
                // deleting it here does.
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
            // Moved to another machine while open, here or from another device: it goes on there.
            host.onTransferred = { [weak self] id, machine in
                guard let self, case .conversation(host.id, id) = self.selection, let there = self.host(hostId: machine) else { return }
                self.selection = .conversation(host: there.id, id: id)
            }
        }
    }

    /// A machine of the owner's: when it refuses the token this device has, or there is none yet,
    /// the device's certificate gets a new one.
    private static func host(_ record: MachineRecord) -> HostModel {
        let id = record.id
        let membership = Owner.joinedDeviceID
        let account = MachineStore.tokenAccount(id, membership: membership)
        let host = HostModel(id: id, name: record.name, routes: record.urls, hostId: record.hostId, token: { MachineStore.token(for: account) }, renew: {
            guard Owner.joinedDeviceID == membership else { throw CancellationError() }
            let routes = MachineStore.load().first { $0.id == id }?.lastReachedFirst ?? record.urls
            let opened = try await DeviceSession.open(routes: routes, hostId: record.hostId, previous: MachineStore.token(for: account))
            guard Owner.joinedDeviceID == membership else { throw CancellationError() }
            Keychain.machines.write(opened.token, for: account)
            return opened.token
        })
        return host
    }

    /// What a machine tells of itself that this device keeps: its way in through the tunnel, and
    /// its name, shown while it does not answer.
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

    private static let ownHostKey = "orzen.ownHostId"

    /// The Mac's own Host, as it says it is: kept to tell it from the others the synced list has,
    /// and a machine taken for it before (a second row of this Mac) goes, the list left as it is.
    private func ownHost(_ hostId: String) {
        if UserDefaults.standard.string(forKey: Self.ownHostKey) != hostId { UserDefaults.standard.set(hostId, forKey: Self.ownHostKey) }
        for record in machines where record.hostId == hostId { removeMachine(record.id, forgetting: false) }
    }

    /// What a machine told of itself and the others: kept in the synced list, and the machines this
    /// device does not have yet are added and reached.
    private func learnMachines(_ state: MachineState) {
        // A host removed on another client, or here while no other host took it: it goes or stays out.
        let removed = Set(state.revoked ?? []).union(Owner.revokingHosts)
        for record in machines where record.hostId.map(removed.contains) == true { removeMachine(record.id) }
        Owner.learn(state.owned.filter { !removed.contains($0.hostId) }, owner: state.owner)
        let here = Set(hosts.compactMap { $0.connection.hello?.host.id } + machines.compactMap(\.hostId))
        for owned in state.owned where MachineStore.addsOwned && !here.contains(owned.hostId) && !removed.contains(owned.hostId) && !owned.routes.isEmpty {
            adopt(MachineRecord(owned))
        }
    }

    /// A machine not yet among the owner's, reached with its main token (the Mac's own, one added
    /// on the Mac): this device has the owner's key, so it enrolls it, telling it where the others are.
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

    /// The owner's key came by an invitation (`Invite`): this device signs its certificate with the
    /// key in use, the machines it does not have yet are added and reached, and two owners' keys are
    /// made one.
    func ownerArrived() {
        Owner.certifyHere()
        // Machines that answered before the key came enroll with it now, and take this device under
        // its certificate.
        for host in hosts where host.isConnected {
            host.readMachines()
            host.takeCertificate()
        }
        ownerChanges += 1
        let here = Set(machines.compactMap(\.hostId)).union(Owner.revokingHosts)
        for owned in Owner.keys.flatMap({ Owner.machines(of: $0.id) }) where MachineStore.addsOwned && !here.contains(owned.hostId) && !owned.routes.isEmpty {
            adopt(MachineRecord(owned))
        }
        mergeOwners()
    }

    /// With two owners' keys here (made on two devices before either synced, or one came by an
    /// invitation), the others are handed over to the one in use on every machine reached: both
    /// keys sign it, and the machines pass it on (docs/connection.md). Another key goes once one of
    /// its machines took it, or at once when it has none; until then this runs again as machines connect.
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

    /// Runs `hook` for each machine now and for each one added later.
    func forEachHost(_ hook: @escaping (HostModel) -> Void) {
        hostHooks.append(hook)
        for host in hosts { hook(host) }
    }

    // MARK: Machines

    /// A machine's routes as it tells them (`MachineRecord.learn`): kept, and handed to its connection.
    func learnRoutes(of hostId: String, _ change: (inout MachineRecord) -> Bool) {
        guard let index = machines.firstIndex(where: { $0.hostId == hostId || $0.id == hostId }), change(&machines[index]) else { return }
        MachineStore.save(machines)
        host(machines[index].id)?.connection.learn(routes: machines[index].urls)
    }

    /// Adds a machine whose routes answered, with the token it gave (its main token, on the Mac):
    /// saved, its token in the keychain, and connected at once.
    func addMachine(name: String, routes: [String], token: String, hostId: String) {
        // The same machine again, by another route: its routes and token are updated.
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

    /// Which agents' usage rings show and in what order: the newest any machine keeps.
    var limitsDisplay: LimitsDisplay { hosts.limitsDisplay }

    /// Sets which usage rings show and their order, on every machine reached.
    func changeLimitsDisplay(order: [String], hidden: [String]) {
        let display = LimitsDisplay(order: order, hidden: hidden, at: ISO8601DateFormatter().string(from: Date()))
        for host in hosts { host.shareLimitsDisplay(display) }
    }

    /// The agents with usage rings, each once, in the order chosen: what settings lists to arrange.
    var limitsAgents: [(id: String, name: String)] {
        var names: [String: String] = [:]
        var agents: [String] = []
        for host in hosts {
            for entry in host.limits where !(entry.limits?.windows ?? []).isEmpty && names[entry.agent] == nil {
                names[entry.agent] = host.agentName(entry.agent)
                agents.append(entry.agent)
            }
        }
        return limitsDisplay.arranged(agents).map { (id: $0, name: names[$0] ?? $0) }
    }

    func orderMachines(_ ids: [String]) {
        let place = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($1, $0) })
        machines.sort { (place[$0.id] ?? -1) < (place[$1.id] ?? -1) }
        hosts.sort { (place[$0.id] ?? -1) < (place[$1.id] ?? -1) }
        MachineStore.save(machines)
    }

    /// Renames a machine itself, as its Host keeps it: every device, notification and other machine
    /// shows the new name. An empty name keeps the one it has.
    func renameMachine(_ id: String, to next: String) async throws {
        let name = next.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let host = host(id), host.name != name else { return }
        try await host.rename(name)
    }

    func setRoutes(_ id: String, _ routes: [String]) {
        guard let index = machines.firstIndex(where: { $0.id == id }), !routes.isEmpty else { return }
        machines[index].routes = routes
        MachineStore.save(machines)
        host(id)?.connection.setRoutes(machines[index].urls)
    }

    /// Takes a host out of the owner's devices: every host reached is told and passes it on (with
    /// none but itself, the next to connect), and every client drops it as it next hears from a host.
    /// The conversations on it stay there.
    func removeHost(_ id: String) async {
        guard let host = host(id) else { return }
        if let hostId = host.connection.hello?.host.id ?? machines.first(where: { $0.id == id })?.hostId, Owner.key != nil {
            // Kept until another host takes it: the removed one does not pass on its own revocation.
            // The host itself first, while it still answers this client, then the others.
            Owner.revokingHost(hostId)
            let taken = (try? await revoke(hostId, at: [host] + hosts.filter { $0 !== host })) ?? []
            if taken.contains(where: { $0 !== host }) { Owner.revokedHost(hostId) }
        }
        removeMachine(id)
    }

    /// Forgets a machine on this device: its token, its cached conversations' place in the list.
    /// Nothing changes on the machine itself.
    /// `forgetting`: the owner's other devices no longer see it either (the synced list).
    func removeMachine(_ id: String, forgetting: Bool = true) {
        // This device's own is no machine of the list's.
        guard machines.contains(where: { $0.id == id }), let host = host(id) else { return }
        if case .conversation(id, _) = selection { selection = .new }
        host.stop()
        hosts.removeAll { $0.id == id }
        if draft.host == id { draft.host = hosts.first?.id ?? ""; draft.cwd = nil }
        if forgetting, let hostId = machines.first(where: { $0.id == id })?.hostId { Owner.forget(hostId) }
        machines.removeAll { $0.id == id }
        MachineStore.save(machines)
        Keychain.machines.remove(MachineStore.tokenAccount(id, membership: Owner.joinedDeviceID))
    }

    func start() {
        Perf.log.info("app start \(Perf.sinceLaunch() * 1000, format: .fixed(precision: 0)) ms after launch")
        for host in hosts { host.start() }
        selectionChanged(from: nil)
        for host in hosts { host.preload(host.sidebar.recent.prefix(6).map(\.id)) }
    }

    /// Called once the window is built, before it shows.
    func finishLoading() {
        for host in hosts { host.finishLoading() }
    }

    func host(_ key: String) -> HostModel? { hosts.first { $0.id == key } }

    /// The requests of every machine's own, which no conversation asked, oldest first: each shows
    /// in whatever conversation is open, after that conversation's own.
    var machineRequests: [(host: HostModel, item: Item)] {
        hosts.flatMap { host in host.machineRequests.map { (host, $0) } }.sorted { $0.item.createdAt < $1.item.createdAt }
    }

    /// A machine by its Host's own id, as notifications name it: the one connected with it, or
    /// added with it before it connects.
    func host(hostId: String) -> HostModel? { hosts.first { $0.connection.hostId == hostId } }

    /// Opens a conversation chosen in the list. One with an answer that ended since it was last
    /// read opens where that answer starts, as a notice of it does; any other, where it was left.
    /// One never read anywhere opens where it was left too: from no reading, the first answer of
    /// all would be the one gone to.
    func open(host: HostModel, id: String) {
        if let conversation = host.conversations[id], conversation.isUnread, let readAt = conversation.readAt { host.open(id).readFrom(readAt) }
        selection = .conversation(host: host.id, id: id)
    }

    /// The same for a place in the list: the Mac's sidebar, clicked or moved through by keys.
    func open(_ target: Selection) {
        if case .conversation(let key, let id) = target, let host = host(key) { open(host: host, id: id) } else { selection = target }
    }

    /// Opens the conversation a notification or an in-app banner told of. One telling of an ended
    /// turn opens where its unread answer starts, not at the foot: read before it is marked read.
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

    /// Where a conversation is, as a notification says, the push service's too: its project (or
    /// the chats), then its machine.
    func place(of conversation: Conversation, on host: HostModel) -> String {
        "\(host.placeName(conversation.isProject ? conversation.projectPath : nil)) · \(host.name)"
    }

    /// Kept for the next launch, which on the Mac opens it again.
    func saveSelection() { save(selection, "selection") }

    var current: (host: HostModel, conversation: Conversation?, id: String)? {
        guard case .conversation(let key, let id) = selection, let host = host(key) else { return nil }
        return (host, host.conversations[id], id)
    }

    private func selectionChanged(from old: Selection?) {
        onSelectionChange?()
        keptUnread = nil
        // The open conversation's group is always shown open: closed by hand, it follows its
        // state again; opened by hand, it stays open once you are back.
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

    /// Each machine watches its conversations among them; those come to sight are read.
    private func alsoShownChanged() {
        for host in hosts {
            var ids = Set<String>()
            for case .conversation(host.id, let id) in alsoShown { ids.insert(id) }
            host.showPages(ids)
            if Device.isActive { for id in ids where host.conversations[id]?.isUnread == true { host.markRead(id) } }
        }
    }

    /// Seeing a conversation reads it on every device.
    func markRead() {
        guard Device.isActive else { return }
        for case .conversation(let key, let id) in alsoShown where host(key)?.conversations[id]?.isUnread == true { host(key)?.markRead(id) }
        guard let current else { return }
        if let kept = keptUnread, kept.id == current.id, kept.activityAt == current.conversation?.activityAt { return }
        keptUnread = nil
        current.host.markRead(current.id)
    }

    /// The open conversation marked unread stays so until it is left or moves on.
    @ObservationIgnored private var keptUnread: (id: String, activityAt: String)?

    /// To come back to later, on every device, as a mail is marked unread.
    func markUnread(host: HostModel, id: String) {
        if case .conversation(host.id, id) = selection, let activityAt = host.conversations[id]?.activityAt { keptUnread = (id, activityAt) }
        host.setRead(id, false)
    }

    // MARK: New conversations

    /// The new page, starting from the machine's defaults (set in the settings, kept by its Host
    /// for every device); a project then brings back what was chosen last for it.
    func newConversation(host key: String? = nil, cwd: String?? = nil) {
        if let key { draft.host = key }
        settingsBeforeProject = nil
        applyDefaults()
        if let cwd { choosePlace(cwd) } else if let place = draft.cwd { choosePlace(place) }
        selection = .new
    }

    /// The model and effort `agent` starts with on `host`: those set for it in the settings, while
    /// the machine still has that model; else the agent's own.
    func startingChoice(for agent: String, on host: HostModel) -> (model: String?, effort: String?) {
        let info = host.agent(agent)
        let chosen = host.newConversationDefaults.agents[agent]
        let model = chosen?.model.flatMap { id in info?.models.contains { $0.id == id } == true ? id : nil }
        return (model, chosen?.effort)
    }

    /// Puts the draft's agent, model and effort back to the machine's defaults.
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

    /// Where a new conversation starts; a project brings back the agent, model and effort chosen
    /// last for it, while that agent is there to use.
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
            // A place with none of its own does not take on the last project's.
            (draft.agent, draft.model, draft.effort) = before
            settingsBeforeProject = nil
        }
    }

    /// The new conversation's settings as they were before a project brought back its own.
    @ObservationIgnored private var settingsBeforeProject: (agent: String?, model: String?, effort: String?)?

    /// What the project starts with next: chosen on the new page, changed in one of its
    /// conversations, or started with.
    func remember(_ choice: ProjectChoice, host: String, cwd: String) {
        projectChoices["\(host)|\(cwd)"] = choice
        // The 200 used last are plenty.
        if projectChoices.count > 200, let oldest = projectChoices.min(by: { $0.value.usedAt < $1.value.usedAt })?.key {
            projectChoices[oldest] = nil
        }
    }

    func draftAgent(on host: HostModel, draft: Draft? = nil) -> AgentInfo? {
        if let id = (draft ?? self.draft).agent, let agent = host.agent(id), agent.available { return agent }
        return host.composerAgents.first { $0.available } ?? host.agents.first { $0.available }
    }

    /// `open`: false starts it in the background (⌘↩ on the new page), the page staying for the
    /// next one, as T3 Code does. `draft` is the page as it was when sent, so choosing another
    /// machine or folder while it goes does not move it. `made` is told the conversation as the Host
    /// has made it, before it opens. Whether it started.
    @discardableResult
    func start(text: String, attachments: [String] = [], open: Bool = true, draft: Draft? = nil,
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
            self.draft.permissionMode = nil
            made?(host, id)
            if open { selection = .conversation(host: host.id, id: id) }
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// Moves a conversation to a folder on another machine: its records go there with their ids and
    /// it is gone here; open, it opens there.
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

    // MARK: The open conversation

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

    // MARK: Persistence

    private func save<T: Encodable>(_ value: T, _ key: String) {
        UserDefaults.standard.set(try? JSONEncoder().encode(value), forKey: "orzen.\(key)")
    }

    private func load<T: Decodable>(_ key: String) -> T? {
        guard let data = UserDefaults.standard.data(forKey: "orzen.\(key)") else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}

extension [HostModel] {
    /// Which agents' usage rings show and in what order: the newest these machines keep.
    @MainActor var limitsDisplay: LimitsDisplay {
        compactMap(\.limitsDisplay).max { $0.at < $1.at } ?? LimitsDisplay()
    }
}
