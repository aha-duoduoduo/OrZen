import Foundation
import Observation
import OrZenKit

@MainActor @Observable
final class HostModel: Identifiable {
    let id: String
    private let membership = Owner.joinedDeviceID
    private(set) var name: String
    private(set) var state: ConnectionState = .idle
    /// Out of reach, as the app shows it: from a try that failed until connected again. A connection
    /// being made or made again after a drop (the phone stops the app soon after it leaves the
    /// screen) changes nothing on screen, and what is sent meanwhile waits for it.
    private(set) var isOffline = false
    private(set) var conversations: [String: Conversation] = [:]
    private(set) var agents: [AgentInfo] = []
    var limits: [LimitsEntry] = []
    #if os(macOS)
    private(set) var usageWindowAgents: [String]?
    static let knownUsageWindowAgents = ["codex", "claude-code"]
    #endif
    private(set) var machineRequests: [Item] = []
    private(set) var counts = ActivityCounts()
    private(set) var sidebar = SidebarIndex()
    @ObservationIgnored let preferences: HostPreferences
    var projectNames: [String: String] { preferences.projectNames }
    var newConversationDefaults: NewConversationDefaults { preferences.newConversationDefaults }
    var limitsDisplay: LimitsDisplay? { preferences.limitsDisplay }
    var composerHarnesses: [String]? { preferences.composerHarnesses }
    /// The harnesses shown in the composer's picker for this machine, at most four.
    var composerAgents: [AgentInfo] { ComposerHarnesses.shown(in: installedAgents, chosen: composerHarnesses) }
    var installedAgents: [AgentInfo] { agents.filter(\.isInstalled) }
    var update: HostUpdate?
    private(set) var hostVersion: String?
    var latestSource: SourceCommit?
    private(set) var teamChanges: [String: Int] = [:]

    @ObservationIgnored var onConversationChanged: ((String) -> Void)?
    @ObservationIgnored var onTransferred: ((String, String) -> Void)?
    @ObservationIgnored var onFailure: ((String) -> Void)?
    @ObservationIgnored var onStatusChange: ((_ old: Conversation, _ new: Conversation) -> Void)?
    @ObservationIgnored var onRequests: (() -> Void)?

    @ObservationIgnored private var seq = 0
    @ObservationIgnored let connection: HostConnection
    @ObservationIgnored private let token = LockedValue<String?>(nil)
    /// Reads the token, off the main thread: the local Host's through `security`, an added
    /// machine's from the app's keychain items.
    @ObservationIgnored private let readToken: @Sendable () -> String?
    @ObservationIgnored let store: SnapshotStore
    @ObservationIgnored var opened: [String: ConversationModel] = [:]
    @ObservationIgnored private(set) var connections = 0
    @ObservationIgnored private var removed: Set<String> = []
    @ObservationIgnored private var swept = false
    @ObservationIgnored var recent: [String] = []
    @ObservationIgnored var watching: String?
    @ObservationIgnored var watchingBeside: String?
    @ObservationIgnored var watchingPages: Set<String> = []
    @ObservationIgnored var fetching: Set<String> = []
    @ObservationIgnored var limitsTask: Task<Void, Never>?
    @ObservationIgnored private var agentsTask: Task<Void, Never>?
    @ObservationIgnored private var agentsTag: String?
    @ObservationIgnored var archivedListing: SnapshotStore.ArchivedListing?
    @ObservationIgnored private var loading: Pending<LoadedList?>?
    @ObservationIgnored private var commandLists: [String: (at: Date, commands: [AgentCommand])] = [:]
    @ObservationIgnored private let renew: (@MainActor () async throws -> String)?

    init(id: String, name: String, routes: [URL], hostId: String? = nil, knownId: (@Sendable () -> String?)? = nil, token readToken: @escaping @Sendable () -> String?,
         renew: (@MainActor () async throws -> String)? = nil) {
        self.id = id
        self.name = name
        self.readToken = readToken
        self.renew = renew
        #if os(macOS)
        usageWindowAgents = UserDefaults.standard.stringArray(forKey: "orzen.usageWindowAgents." + id)
        #endif
        platform = UserDefaults.standard.string(forKey: "platform|\(id)")
        machine = UserDefaults.standard.data(forKey: "machine|\(id)").flatMap { try? JSONDecoder().decode(MachineInfo.self, from: $0) }
        store = SnapshotStore(hostKey: id)
        let token = self.token
        // None yet is read again at each try: the Mac app's own Host makes its token as it is
        // installed (HostInstall), after the app first looked.
        connection = HostConnection(routes: routes, clientName: Device.clientName, token: {
            if let known = token.get() { return known }
            let read = readToken()
            if read != nil { token.set(read) }
            return read
        })
        connection.hostId = hostId
        connection.knownId = knownId
        preferences = HostPreferences(hostKey: id, connection: connection)
        let store = self.store
        loading = Pending { store.loadConversations().map(LoadedList.init) }
        connection.onState = { [weak self] state in
            self?.state = state
            if let route = self?.connection.url, self?.route != route { self?.route = route }
            if state == .connected, let self { Perf.log.info("host \(self.id, privacy: .public) connected by \(HostConnection.isTunnel(self.connection.url) ? "tunnel" : "local", privacy: .public)") }
            self?.followTunnel()
            switch state {
            case .connected: self?.isOffline = false
            case .failed: self?.isOffline = true
            case .idle, .connecting: break
            }
            if state != .connected, self?.machineRequests.isEmpty == false { self?.machineRequests = [] }
            if state != .connected, let self { for id in onScreen { opened[id]?.awaitNews() } }
            Perf.log.info("host state \(String(describing: state), privacy: .public)")
        }
        preferences.onFailure = { [weak self] error in
            guard let self else { return }
            self.onFailure?(String(localized: "\(self.name) 的设置没有保存：\(error.localizedDescription)").spacedName)
        }
        connection.onConnected = { [weak self] in
            self?.catchUp()
        }
        if let renew {
            connection.onRefused = { [weak self] in
                Task { @MainActor [weak self] in
                    do {
                        let value = try await renew()
                        self?.token.set(value)
                        self?.connection.connect()
                    } catch {
                        self?.connection.refused(error.localizedDescription)
                    }
                }
            }
        }
        connection.onTiming = { method, bytes, reply, decode in
            #if ORZEN_TEST_HOOKS
            ScaleProbe.received += bytes
            #endif
            guard reply + decode > .milliseconds(30) else { return }
            Perf.log.info("request \(method, privacy: .public) \(bytes) bytes reply=\(reply, privacy: .public) decode=\(decode, privacy: .public)")
        }
        connection.onChanges = { [weak self] changes in self?.apply(changes) }
        connection.onDelta = { [weak self] delta in self?.opened[delta.conversationId]?.apply(delta) }
        connection.onRequests = { [weak self] requests in
            if self?.machineRequests != requests { self?.machineRequests = requests }
            self?.onRequests?()
        }
        connection.onInstalls = { [weak self] in self?.onInstalls?() }
        connection.onHost = { [weak self] host in
            self?.named(host.name)
            self?.hostVersion = host.version
            #if os(iOS)
            // Pushes turned on again there: the phone's key may be new since.
            self?.followPush()
            #endif
        }
        connection.onExtension = { [weak self] name, event, data in
            guard let self else { return }
            if name == "moves", event == "transferred", let id = data?["conversationId"]?.string, let machine = data?["machine"]?.string {
                self.onTransferred?(id, machine)
                return
            }
            if name == "preferences", event == "changed" {
                if let data, let encoded = try? JSONEncoder().encode(data), let shared = try? JSONDecoder().decode(SharedPreferences.self, from: encoded) {
                    self.preferences.keep(shared)
                }
                return
            }
            if name == "agents", event == "changed" {
                self.refreshAgents()
                return
            }
            if name == "limits", event == "changed" {
                self.keepPushedLimits(data)
                return
            }
            if name == "relay", event == "teamChanged", let cwd = data?["cwd"]?.string {
                self.teamChanges[cwd, default: 0] += 1
                return
            }
            guard name == "files" else { return }
            switch event {
            case "iconChanged": if let cwd = data?["cwd"]?.string { ProjectIcons.shared.reload(host: self, cwd: cwd) }
            case "checkIcon": ProjectIcons.shared.check(data, for: self)
            default: break
            }
        }
    }

    var isConnected: Bool { state == .connected }
    func offers(_ method: String) -> Bool { connection.hello?.methods.contains(method) ?? false }

    func finishLoading() {
        guard let loading else { return }
        self.loading = nil
        guard let list = loading.wait() else { return }
        seq = list.seq
        conversations = list.conversations
        sidebar = list.sidebar
        counts = sidebar.counts
    }

    func start() {
        finishLoading()
        let readToken = self.readToken
        Task {
            let value = await Task.detached(priority: .userInitiated) { readToken() }.value
            token.set(value)
            connection.connect()
        }
    }

    func paired(token value: String, routes: [URL]) {
        token.set(value)
        connection.reconnect(routes: routes)
    }

    func stop() {
        connection.disconnect()
        agentsTask?.cancel()
        limitsTask?.cancel()
    }

    private(set) var tunnelStatus: Tunnel.Status?
    @ObservationIgnored private var tunnelWatch: Task<Void, Never>?
    @ObservationIgnored var onTunnelRoute: ((String) -> Void)?
    @ObservationIgnored var onMachines: ((MachineState) -> Void)?
    @ObservationIgnored var onInstalls: (() -> Void)?

    @ObservationIgnored var onName: ((String) -> Void)?

    var canRename: Bool { connection.hello?.methods.contains("host.rename") == true }

    func rename(_ next: String) async throws {
        let renamed: HostIdentity = try await request("host.rename", ["name": .string(next)])
        named(renamed.name)
        readMachines()
    }

    private func named(_ next: String) {
        guard next != name else { return }
        name = next
        onName?(next)
    }

    func renameProject(_ cwd: String, to next: String) { preferences.renameProject(cwd, to: next) }
    func changeNewConversationDefaults(_ change: (inout NewConversationDefaults) -> Void) { preferences.changeNewConversationDefaults(change) }
    func setComposerHarnesses(_ ids: [String]?) { preferences.setComposerHarnesses(ids) }
    func shareLimitsDisplay(_ display: LimitsDisplay) { preferences.shareLimitsDisplay(display) }

    private(set) var platform: String?

    private(set) var machine: MachineInfo?

    var machineSymbol: String {
        switch machine?.kind {
        case "macbook": "laptopcomputer"
        case "mac-mini": "macmini"
        case "mac-studio": "macstudio"
        case "imac": "desktopcomputer"
        case "mac-pro": "macpro.gen3"
        case "synology": "server.rack"
        case "server": "xserve"
        default: platform == nil || platform == "darwin" ? "laptopcomputer" : "xserve"
        }
    }

    var routeLabel: String {
        let route = route ?? connection.url
        return HostConnection.isTunnel(route) ? Tunnel.label(tunnelStatus) : Route.label(route)
    }
    /// What the settings say beside the route in use.
    var routeUse: String {
        (HostConnection.isTunnel(route ?? connection.url) ? Tunnel.way(tunnelStatus) : nil) ?? String(localized: "正在使用")
    }
    private(set) var route: URL?

    private func followTunnel() {
        tunnelWatch?.cancel()
        tunnelWatch = nil
        tunnelStatus = nil
        guard isConnected, let address = Route.tunnelAddress(connection.url) else { return }
        tunnelWatch = Task { [weak self] in
            while !Task.isCancelled {
                let status = await Task.detached { Tunnel.status(address: address) }.value
                guard !Task.isCancelled else { return }
                if self?.tunnelStatus != status { self?.tunnelStatus = status }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func learnTunnelRoute() async {
        guard offers("tunnel.status") else { return }
        struct Reply: Decodable { var state: String; var route: String? }
        for _ in 0..<12 {
            guard let reply: Reply = try? await connection.request("tunnel.status") else { return }
            if let route = reply.route {
                onTunnelRoute?(route)
                return
            }
            guard reply.state == "starting" else { return }
            try? await Task.sleep(for: .seconds(5))
        }
    }

    func agent(_ id: String) -> AgentInfo? { agents.first { $0.id == id } }

    func commands(agent: String, cwd: String?) async -> [AgentCommand] {
        let key = "\(agent)|\(cwd ?? "")"
        if let cached = commandLists[key], Date().timeIntervalSince(cached.at) < 300 { return cached.commands }
        var params: [String: JSONValue] = ["agent": .string(agent)]
        if let cwd { params["cwd"] = .string(cwd) }
        guard let result: CommandsResult = try? await connection.request("agents.commands", params) else { return commandLists[key]?.commands ?? [] }
        commandLists[key] = (Date(), result.commands)
        return result.commands
    }
    func agentName(_ id: String) -> String { agent(id)?.name ?? id }

    func folders(_ path: String?) async throws -> FolderListing {
        try await connection.request("files.folders", path.map { ["path": .string($0)] } ?? [:])
    }

    func searchFiles(_ query: String, conversation: String?, cwd: String?) async -> [ProjectEntry]? {
        var params: [String: JSONValue] = ["query": .string(query), "limit": 30]
        if let conversation { params["conversationId"] = .string(conversation) } else if let cwd { params["cwd"] = .string(cwd) } else { return nil }
        let result: ProjectEntries? = try? await connection.request("files.search", params)
        return result?.entries
    }

    #if os(iOS)
    func followPush() {
        guard !PushService.disabledForTest, connection.hello?.methods.contains("webhooks.follow") == true else { return }
        Task {
            // The key as it is when sent: of two of these, the later must not carry the older one.
            guard Owner.joinedDeviceID == membership, let id = connection.hello?.host.id, let seal = PushSealKey.hex(for: id) else { return }
            try? await connection.send("webhooks.follow", ["key": .string(PushService.key), "seal": .string(seal), "language": .string(HostConnection.language)])
        }
    }
    #endif

    func readMachines() {
        Task {
            if let state: MachineState = try? await request("machines.state"), membership == Owner.joinedDeviceID {
                if let prior = try? Owner.previousDeviceRevocation(), state.revoked?.contains(prior.id) == true {
                    Owner.finishedRevokingPreviousDevice(prior.id)
                }
                onMachines?(state)
            }
        }
    }

    private func catchUp() {
        guard membership == Owner.joinedDeviceID else { return }
        connections += 1
        let current = connections
        #if os(iOS)
        if let previous = try? Owner.previousDeviceRevocation(), offers("machines.revoke") {
            Task {
                guard Owner.joinedDeviceID == membership else { return }
                do {
                    try await connection.send("machines.revoke", ["revocation": previous.revocation], timeout: .seconds(5))
                    Owner.finishedRevokingPreviousDevice(previous.id)
                } catch { /* A later connection can pass it on. */ }
            }
        }
        #endif
        Task { await learnTunnelRoute() }
        readMachines()
        #if os(iOS)
        followPush()
        #endif
        Task {
            let started = ContinuousClock.now
            do {
                if let hello = connection.hello {
                    named(hello.host.name)
                    if let kind = hello.host.platform, kind != platform {
                        platform = kind
                        UserDefaults.standard.set(kind, forKey: "platform|\(id)")
                    }
                    let listed = UserDefaults.standard.string(forKey: listedHostKey)
                    if hello.seq < seq || listed != hello.host.id {
                        seq = 0
                        conversations = [:]
                        sidebar = SidebarIndex()
                        counts = sidebar.counts
                    }
                    if listed != hello.host.id {
                        UserDefaults.standard.set(hello.host.id, forKey: listedHostKey)
                        #if os(macOS)
                        usageWindowAgents = nil
                        UserDefaults.standard.removeObject(forKey: "orzen.usageWindowAgents." + id)
                        #endif
                    }
                    #if os(macOS)
                    if !offers("limits.get") { rememberUsageWindowAgents([]) }
                    #endif
                    noteUpdate(hello)
                    hostVersion = hello.host.version
                    latestSource = hello.latest
                }
                // The first time without the answers' starts, which the list does not show; a
                // catch-up keeps them, for what finished meanwhile to be told by its answer.
                var params: [String: JSONValue] = ["since": .number(Double(seq))]
                if seq == 0 { params["previews"] = false }
                let sync: SyncResult = try await connection.request("sync", params)
                keep(all: sync.conversations)
                for conversation in sync.conversations { onConversationChanged?(conversation.id) }
                seq = max(seq, sync.seq)
                saveConversations()
                Perf.log.info("sync \(sync.conversations.count) conversations ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
                refreshAgents()
                refreshLimits()
                preferences.refresh()
                readMachine()
                // Those are small. What is on screen waits for none of their answers: the agent list
                // waits for every agent, which can take long right after the Host starts.
                Task {
                    if let watching { await watch(watching) }
                }
                Task {
                    if let watchingBeside, watchingBeside != watching { await watchBeside(watchingBeside) }
                }
                for id in watchingPages where id != watching && id != watchingBeside { Task { await watchPage(id) } }
                if offers("requests.list"), let listed: MachineRequests = try? await connection.request("requests.list"), listed.requests != machineRequests {
                    machineRequests = listed.requests
                }
                onRequests?()
                onInstalls?()
                loadArchived()
            } catch {
                // A dropped connection calls back here once it is up again.
                try? await Task.sleep(for: .seconds(3))
                if isConnected, current == connections { catchUp() }
            }
        }
    }

    /// Agents again every 5 minutes, or every 30 seconds while one is unavailable: the Host
    /// probes an unavailable agent again after 30 seconds and does not announce the result, and
    /// looks again for a program not installed, which the user may install meanwhile.
    func refreshAgents() {
        agentsTask?.cancel()
        agentsTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let started = ContinuousClock.now
                if let answer: Tagged<AgentsList> = try? await self.connection.request("agents.list", ["known": .string(self.agentsTag ?? "")]) {
                    if let list = answer.result {
                        self.agentsTag = answer.tag
                        if list.agents != self.agents { self.agents = list.agents }
                    }
                    #if os(macOS)
                    self.rememberUsageWindowAgents(self.agents)
                    #endif
                    Perf.log.info("agents \(self.agents.count) unchanged=\(answer.result == nil) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
                }
                let waiting = self.agents.isEmpty || self.agents.contains { !$0.available }
                try? await Task.sleep(for: .seconds(waiting ? 30 : 300))
            }
        }
    }

    #if os(macOS)
    private func rememberUsageWindowAgents(_ agents: [AgentInfo]) {
        let sources = offers("limits.get") ? agents.filter { agent in
            agent.available && (agent.capabilities?.usageWindows ?? Self.knownUsageWindowAgents.contains(agent.id))
        }.map(\.id).sorted() : []
        guard sources != usageWindowAgents else { return }
        usageWindowAgents = sources
        UserDefaults.standard.set(sources, forKey: "orzen.usageWindowAgents." + id)
    }
    #endif

    private func readMachine() {
        Task { [weak self] in
            guard let self, let info: MachineInfo = try? await self.connection.request("machine.info"), info != self.machine else { return }
            self.machine = info
            UserDefaults.standard.set(try? JSONEncoder().encode(info), forKey: "machine|\(self.id)")
        }
    }

    private func apply(_ changes: ChangeSet) {
        seq = max(seq, changes.seq)
        if let onStatusChange {
            for conversation in changes.conversations where conversation.deletedAt == nil {
                if let old = conversations[conversation.id], conversation.seq >= old.seq, old.status != conversation.status { onStatusChange(old, conversation) }
            }
        }
        keep(all: changes.conversations)
        if !changes.conversations.isEmpty { saveConversations() }
        let items = Dictionary(grouping: changes.items, by: \.conversationId)
        let turns = Dictionary(grouping: changes.turns, by: \.conversationId)
        let tasks = Dictionary(grouping: (changes.tasks ?? []).filter { $0.conversationId != nil }, by: { $0.conversationId ?? "" })
        for id in Set(items.keys).union(turns.keys).union(tasks.keys) {
            guard let model = opened[id] else { continue }
            model.merge(items: items[id] ?? [], turns: turns[id] ?? [], tasks: tasks[id] ?? [], seq: changes.seq)
            fetchTruncated(in: model, items[id] ?? [])
            refreshOutline(of: model)
            saveCopy(model)
        }
        for conversation in changes.conversations { onConversationChanged?(conversation.id) }
    }

    /// A summary as the Host sent it. One that did not change is not written back, so the views
    /// following the list do not run again. One older than what is here is dropped: a reply read on
    /// the Host before a change can be decoded after the push of that change, and would undo it.
    func keep(_ conversation: Conversation) {
        let old = conversations[conversation.id]
        if let old, conversation.seq < old.seq { return }
        if conversation.deletedAt != nil {
            guard old != nil else { return }
            sidebar.update(from: old, to: nil)
            conversations[conversation.id] = nil
            forget(conversation.id)
        } else {
            guard old != conversation else { return }
            sidebar.update(from: old, to: conversation)
            conversations[conversation.id] = conversation
        }
        if sidebar.counts != counts { counts = sidebar.counts }
    }

    /// Many at once, as the first sync brings them: the order is built again once instead of
    /// moving each.
    private func keep(all list: [Conversation]) {
        guard list.count > 64 else { return list.forEach(keep) }
        var next = conversations
        for conversation in list {
            // Older than what is here, as `keep` drops it: a deletion too.
            if let old = next[conversation.id], conversation.seq < old.seq { continue }
            if conversation.deletedAt != nil {
                guard next.removeValue(forKey: conversation.id) != nil else { continue }
                forget(conversation.id)
            } else {
                next[conversation.id] = conversation
            }
        }
        conversations = next
        sidebar = SidebarIndex(next.values)
        if sidebar.counts != counts { counts = sidebar.counts }
    }

    private var listedHostKey: String { "orzen.listedHost.\(id)" }

    func saveConversations() {
        store.save(seq: seq, conversations: conversations)
    }

    func gone(_ id: String) {
        if let old = conversations[id] {
            sidebar.update(from: old, to: nil)
            conversations[id] = nil
            if sidebar.counts != counts { counts = sidebar.counts }
            saveConversations()
        }
        forget(id)
        onConversationChanged?(id)
    }

    private func forget(_ id: String) {
        opened[id] = nil
        removed.insert(id)
        store.remove(id)
    }

    func sweepCopies() {
        guard !swept else { return }
        swept = true
        store.prune(keeping: Set(conversations.keys).union(opened.keys))
    }

    func saveCopy(_ model: ConversationModel) {
        guard !removed.contains(model.id) else { return }
        store.save(model.snapshot, id: model.id)
    }

}
