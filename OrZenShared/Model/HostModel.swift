import Foundation
import Observation
import OrZenKit

/// One machine: its connection, its conversations, agents and usage limits, and the conversations
/// opened on this device. The conversations in sight are watched: the one on screen, the one on
/// the front card, the iPad's other pages (`HostWatching`); the others stay in memory so switching
/// back shows them at once and then catches up from their last sequence number.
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
    /// Remember which sources can show rings across launches. Nil means the Host has not listed
    /// its agents yet; an empty list means it has no sources.
    private(set) var usageWindowAgents: [String]?
    static let knownUsageWindowAgents = ["codex", "claude-code"]
    #endif
    /// The machine's own requests, which no conversation asked (a system dialog on the Mac no
    /// conversation can be told for): shown in whatever conversation is open, kept nowhere; none
    /// while it is out of reach, as they could not be answered.
    private(set) var machineRequests: [Item] = []
    /// What the new-conversation page shows; set only when it changes.
    private(set) var counts = ActivityCounts()
    /// The sidebar's order and ⌘K's list, changed together with `conversations`.
    private(set) var sidebar = SidebarIndex()
    /// The settings the apps share through this Host: projects' names, what a new conversation
    /// starts with, which usage rings show.
    @ObservationIgnored let preferences: HostPreferences
    var projectNames: [String: String] { preferences.projectNames }
    var newConversationDefaults: NewConversationDefaults { preferences.newConversationDefaults }
    var limitsDisplay: LimitsDisplay? { preferences.limitsDisplay }
    var composerHarnesses: [String]? { preferences.composerHarnesses }
    /// The harnesses shown in the composer's picker for this machine, at most four.
    var composerAgents: [AgentInfo] { ComposerHarnesses.shown(in: installedAgents, chosen: composerHarnesses) }
    /// The agents installed on this machine, the ones its settings and composer offer.
    var installedAgents: [AgentInfo] { agents.filter(\.isInstalled) }
    /// An update of this machine's Host this app asked for (`HostUpdates.swift`).
    var update: HostUpdate?
    /// The version its Host runs, as it names it, and the commit its own update source is at
    /// (`HostUpdates.swift`).
    private(set) var hostVersion: String?
    var latestSource: SourceCommit?
    /// How many times each project's board or release changed since launch, as the Host pushed
    /// it: a team panel open on one reads it again.
    private(set) var teamChanges: [String: Int] = [:]

    /// Called when a conversation's summary changes or it is deleted, pushed or caught up after
    /// reconnecting: the one on screen is marked read, or left when it is gone.
    @ObservationIgnored var onConversationChanged: ((String) -> Void)?
    /// A conversation of this machine moved to another, named by its Host's id: same id there.
    @ObservationIgnored var onTransferred: ((String, String) -> Void)?
    /// Something asked of this machine did not happen, in words to show.
    @ObservationIgnored var onFailure: ((String) -> Void)?
    /// A pushed change moved a conversation from one state to another (running, waiting, idle).
    @ObservationIgnored var onStatusChange: ((_ old: Conversation, _ new: Conversation) -> Void)?

    @ObservationIgnored private var seq = 0
    @ObservationIgnored let connection: HostConnection
    @ObservationIgnored private let token = LockedValue<String?>(nil)
    /// Reads the token, off the main thread: the local Host's through `security`, an added
    /// machine's from the app's keychain items.
    @ObservationIgnored private let readToken: @Sendable () -> String?
    @ObservationIgnored let store: SnapshotStore
    /// The conversations opened on this device, and the order they were last opened in (`HostWatching.swift`).
    @ObservationIgnored var opened: [String: ConversationModel] = [:]
    /// Conversations the Host deleted since launch: a page still open on one does not write its
    /// copy back when it is left.
    @ObservationIgnored private var removed: Set<String> = []
    /// Copies here of conversations no longer on the Host, from before deletions cleared theirs,
    /// are swept once the whole list is known.
    @ObservationIgnored private var swept = false
    @ObservationIgnored var recent: [String] = []
    @ObservationIgnored var watching: String?
    /// A second conversation followed beside the one on screen: the side question or subagent on
    /// the front card, its answer coming in as it is written.
    @ObservationIgnored var watchingBeside: String?
    /// More conversations on screen at once: the iPad's other pages, in any of its windows.
    @ObservationIgnored var watchingPages: Set<String> = []
    @ObservationIgnored var fetching: Set<String> = []
    @ObservationIgnored var limitsTask: Task<Void, Never>?
    @ObservationIgnored private var agentsTask: Task<Void, Never>?
    @ObservationIgnored private var loading: Pending<LoadedList?>?
    /// Commands by agent and folder, kept 5 minutes as the Host keeps them.
    @ObservationIgnored private var commandLists: [String: (at: Date, commands: [AgentCommand])] = [:]
    @ObservationIgnored private let renew: (@MainActor () async throws -> String)?
    @ObservationIgnored private var trading = false

    /// `renew`: how a machine of the owner's gives this device a fresh token, its certificate traded
    /// for one (`DeviceSession`); none for the Mac's own Host, reached with its main token.
    init(id: String, name: String, routes: [URL], hostId: String? = nil, token readToken: @escaping @Sendable () -> String?,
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
        preferences = HostPreferences(hostKey: id, connection: connection)
        let store = self.store
        loading = Pending { store.loadConversations().map(LoadedList.init) }
        connection.onState = { [weak self] state in
            self?.state = state
            // Connected again by another route, quietly, the state stays as it was.
            if let route = self?.connection.url, self?.route != route { self?.route = route }
            if state == .connected, let self { Perf.log.info("host \(self.id, privacy: .public) connected by \(HostConnection.isTunnel(self.connection.url) ? "tunnel" : "local", privacy: .public)") }
            self?.followTunnel()
            switch state {
            case .connected: self?.isOffline = false
            case .failed: self?.isOffline = true
            case .idle, .connecting: break
            }
            if state != .connected, self?.machineRequests.isEmpty == false { self?.machineRequests = [] }
            Perf.log.info("host state \(String(describing: state), privacy: .public)")
        }
        preferences.onFailure = { [weak self] error in
            guard let self else { return }
            self.onFailure?(String(localized: "\(self.name) 的设置没有保存：\(error.localizedDescription)").spacedName)
        }
        connection.onConnected = { [weak self] in
            self?.catchUp()
            self?.takeCertificate()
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
            guard reply + decode > .milliseconds(30) else { return }
            Perf.log.info("request \(method, privacy: .public) \(bytes) bytes reply=\(reply, privacy: .public) decode=\(decode, privacy: .public)")
        }
        connection.onChanges = { [weak self] changes in self?.apply(changes) }
        connection.onDelta = { [weak self] delta in self?.opened[delta.conversationId]?.apply(delta) }
        connection.onRequests = { [weak self] requests in
            if self?.machineRequests != requests { self?.machineRequests = requests }
        }
        connection.onHost = { [weak self] host in
            self?.named(host.name)
            self?.hostVersion = host.version
        }
        connection.onExtension = { [weak self] name, event, data in
            guard let self else { return }
            // A conversation of this machine moved to another: by its Host's id.
            if name == "moves", event == "transferred", let id = data?["conversationId"]?.string, let machine = data?["machine"]?.string {
                self.onTransferred?(id, machine)
                return
            }
            // The shared settings changed on another device: shown at once.
            if name == "preferences", event == "changed" {
                if let data, let encoded = try? JSONEncoder().encode(data), let shared = try? JSONDecoder().decode(SharedPreferences.self, from: encoded) {
                    self.preferences.keep(shared)
                }
                return
            }
            // A voice input hold's words, from the plugin recognizing it.
            if name == "voice" {
                HostVoice.pushed(event, data)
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
            // An icon chosen, on this device or another: it shows at once.
            case "iconChanged": if let cwd = data?["cwd"]?.string { ProjectIcons.shared.reload(host: self, cwd: cwd) }
            case "checkIcon": ProjectIcons.shared.check(data, for: self)
            default: break
            }
        }
    }

    var isConnected: Bool { state == .connected }
    func offers(_ method: String) -> Bool { connection.hello?.methods.contains(method) ?? false }

    /// Connected to a Host older than the app: some of what the app asks of it is not there.
    var needsUpdate: Bool { isConnected && !HostMethods.missing(from: connection.hello?.methods ?? []).isEmpty }

    /// Takes the list read from this device. It is read and ordered on a background queue while
    /// the window is built; the window waits here only for what is left before it first shows.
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

    /// Paired again: the token the machine gave this time, used from now on. Written to the keychain
    /// alone, the old one went on being refused until the app was opened again.
    func paired(token value: String, routes: [URL]) {
        token.set(value)
        connection.reconnect(routes: routes)
    }

    /// Stops reaching this machine: it was removed.
    func stop() {
        connection.disconnect()
        agentsTask?.cancel()
        limitsTask?.cancel()
    }

    /// The tunnel's state, while it is the route in use.
    private(set) var tunnelStatus: Tunnel.Status?
    @ObservationIgnored private var tunnelWatch: Task<Void, Never>?
    /// Told the machine's way in through the tunnel, for keeping it with its routes.
    @ObservationIgnored var onTunnelRoute: ((String) -> Void)?
    /// What the machine says of itself and the owner's other machines, each time it connects.
    @ObservationIgnored var onMachines: ((MachineState) -> Void)?

    /// The machine's name changed, as its Host says: the app keeps it for when it does not answer.
    @ObservationIgnored var onName: ((String) -> Void)?

    /// Whether its Host takes a new name (one older than that does not).
    var canRename: Bool { connection.hello?.methods.contains("host.rename") == true }

    /// Renames the machine itself: its Host keeps the name, and every device, notification and
    /// other machine shows it.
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

    /// A project's name: the one given to it, else its folder's; the chats have their own.
    func placeName(_ cwd: String?) -> String { Self.placeName(cwd, names: projectNames) }

    /// Conversations that sent messages to this one on their own account, with the names to show
    /// them by; one on another of `others`' machines with that machine's name. A subagent says it
    /// is one, and so does the conversation above it: none of their messages reads as typed.
    func senders(to model: ConversationModel, others: [HostModel] = []) -> [String: String] {
        let own = conversations[model.id]
        var found: [String: String] = [:]
        // Started messages', and those still queued, which have only their turn's.
        let froms = model.items.values.filter { $0.kind == "user" }.map { $0.data["from"] } + model.turns.values.filter(\.isQueued).map(\.from)
        for from in froms {
            guard let id = from?["conversationId"]?.string, found[id] == nil else { continue }
            if let machine = from?["machine"]?.string {
                guard let there = others.first(where: { $0.connection.hostId == machine }), let sender = there.conversations[id], sender.deletedAt == nil else { continue }
                let title = sender.title.isEmpty ? String(localized: "另一个对话") : sender.title
                found[id] = "\(there.name) · " + (sender.isProject ? "\(there.placeName(sender.projectPath)) · \(title)" : title)
                continue
            }
            guard let sender = conversations[id], sender.deletedAt == nil else { continue }
            let title = sender.title.isEmpty ? String(localized: "另一个对话") : sender.title
            if sender.parentId == model.id || (sender.parentId != nil && sender.parentId == own?.parentId) {
                found[id] = String(localized: "子代理 · \(title)")
            } else if own?.parentId == id {
                found[id] = String(localized: "上层对话 · \(title)")
            } else {
                found[id] = sender.isProject ? "\(placeName(sender.projectPath)) · \(title)" : title
            }
        }
        return found
    }

    /// The conversations the lines of extensions in this one open (“已发给”, “已通知”), as they are
    /// called now; one on another of `others`' machines with that machine's name.
    func linkedNames(in model: ConversationModel, others: [HostModel] = []) -> [String: String] {
        var found: [String: String] = [:]
        for item in model.items.values where item.kind.hasPrefix("x.") {
            guard let display = item.data["display"], let id = display["conversation"]?.string, found[id] == nil else { continue }
            let machine = display["machine"]?.string
            let host = machine.map { hostId in others.first { $0.connection.hostId == hostId } } ?? self
            guard let host, let linked = host.conversations[id], linked.deletedAt == nil else { continue }
            let title = linked.title.isEmpty ? String(localized: "新对话") : linked.title
            let name = linked.isProject ? "\(host.placeName(linked.projectPath)) · \(title)" : title
            found[id] = machine == nil ? name : "\(host.name) · \(name)"
        }
        return found
    }

    static func placeName(_ cwd: String?, names: [String: String] = [:]) -> String {
        guard let cwd, !cwd.isEmpty else { return String(localized: "聊天") }
        return names[cwd] ?? URL(fileURLWithPath: cwd).lastPathComponent
    }

    func renameProject(_ cwd: String, to next: String) { preferences.renameProject(cwd, to: next) }
    func changeNewConversationDefaults(_ change: (inout NewConversationDefaults) -> Void) { preferences.changeNewConversationDefaults(change) }
    func setComposerHarnesses(_ ids: [String]?) { preferences.setComposerHarnesses(ids) }
    func shareLimitsDisplay(_ display: LimitsDisplay) { preferences.shareLimitsDisplay(display) }

    /// What kind of machine it is, as its Host says; remembered, for drawing it while it is offline.
    private(set) var platform: String?

    /// Its model and system, as its Host's `machine` extension says; remembered as `platform` is.
    private(set) var machine: MachineInfo?

    /// How a machine is drawn: by its kind, a Synology as a rack, another server as an Xserve; a
    /// Host that does not say, by its platform, a Mac as a laptop.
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

    /// The route in use, as an address and port, or how its tunnel is going.
    var routeLabel: String {
        let route = route ?? connection.url
        return HostConnection.isTunnel(route) ? Tunnel.label(tunnelStatus) : Route.label(route)
    }
    /// The route in use, as the connection last told.
    private(set) var route: URL?

    /// Follows the tunnel while it is the route in use.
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

    /// A device paired at home learns the way in from outside the first time it is connected.
    private func learnTunnelRoute() async {
        guard offers("tunnel.status") else { return }
        struct Reply: Decodable { var state: String; var route: String? }
        // A Host that just restarted answers before its tunnel is up, and a device reconnects at once.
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

    /// The agent's slash commands in a folder, the project's own Skills among them.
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

    /// The project's files and folders matching `query`, best first: the conversation's project,
    /// or before there is one, `cwd`. Nil when the Host could not look.
    /// A folder on this machine and the folders in it; nil: where its conversations start.
    func folders(_ path: String?) async throws -> FolderListing {
        try await connection.request("files.folders", path.map { ["path": .string($0)] } ?? [:])
    }

    func searchFiles(_ query: String, conversation: String?, cwd: String?) async -> [ProjectEntry]? {
        var params: [String: JSONValue] = ["query": .string(query), "limit": 30]
        if let conversation { params["conversationId"] = .string(conversation) } else if let cwd { params["cwd"] = .string(cwd) } else { return nil }
        let result: ProjectEntries? = try? await connection.request("files.search", params)
        return result?.entries
    }

    // MARK: Catching up

    #if os(iOS)
    /// The machine's events name the phones to tell by their push keys: this phone's, as of now.
    func followPush() {
        guard !PushService.disabledForTest, connection.hello?.methods.contains("webhooks.follow") == true else { return }
        let key = PushService.key
        Task {
            guard Owner.joinedDeviceID == membership else { return }
            try? await connection.send("webhooks.follow", ["key": .string(key)])
        }
    }
    #endif

    /// What the machine says of itself and the others, as on each connection (`onMachines`).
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

    /// Paired with this machine before certificates (docs/connection.md), under an ID of its own
    /// there: the token is traded for the one this device's certificate gets, under the ID all the
    /// owner's machines know it by, and the connection opened again with it. Without the owner's
    /// key the paired token goes on as it is.
    func takeCertificate() {
        guard let renew, !trading, let device = connection.hello?.device, device != Owner.deviceId, Owner.certificate != nil else { return }
        trading = true
        Task {
            defer { trading = false }
            guard let value = try? await renew() else { return }
            token.set(value)
            connection.disconnect()
            connection.connect()
        }
    }

    private func catchUp() {
        guard membership == Owner.joinedDeviceID else { return }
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
                    // A Host whose sequence went back was reset, and another Host at this address
                    // (its data started over) numbers its own way, as may one this Mac has not
                    // noted yet: start over from its full list.
                    let listed = UserDefaults.standard.string(forKey: listedHostKey)
                    if hello.seq < seq || listed != hello.host.id {
                        seq = 0
                        conversations = [:]
                        sidebar = SidebarIndex()
                        // The badge too: a Host that starts over empty brings nothing to change it.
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
                // The agent list waits for every agent to answer, which can take long right after
                // the Host starts; the open conversation does not wait for it.
                refreshAgents()
                refreshLimits()
                preferences.refresh()
                readMachine()
                if offers("requests.list"), let listed: MachineRequests = try? await connection.request("requests.list"), listed.requests != machineRequests {
                    machineRequests = listed.requests
                }
                if let watching { await watch(watching) }
                if let watchingBeside, watchingBeside != watching { await watchBeside(watchingBeside) }
                for id in watchingPages where id != watching && id != watchingBeside { await watchPage(id) }
                loadArchived()
            } catch {
                // A dropped connection retries and calls back here.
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
                if let list: AgentsList = try? await self.connection.request("agents.list") {
                    if list.agents != self.agents { self.agents = list.agents }
                    #if os(macOS)
                    self.rememberUsageWindowAgents(list.agents)
                    #endif
                    Perf.log.info("agents \(list.agents.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
                }
                let waiting = self.agents.isEmpty || self.agents.contains { !$0.available }
                try? await Task.sleep(for: .seconds(waiting ? 30 : 300))
            }
        }
    }

    #if os(macOS)
    private func rememberUsageWindowAgents(_ agents: [AgentInfo]) {
        let sources = offers("limits.get") ? agents.filter { agent in
            // Older Hosts omit the capability. Pi reports balances but has no windows of its own.
            agent.available && (agent.capabilities?.usageWindows ?? Self.knownUsageWindowAgents.contains(agent.id))
        }.map(\.id).sorted() : []
        guard sources != usageWindowAgents else { return }
        usageWindowAgents = sources
        UserDefaults.standard.set(sources, forKey: "orzen.usageWindowAgents." + id)
    }
    #endif

    /// Once a connection, as a machine's model and system change only with the machine.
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
            // Only what `keep` takes: not a record older than the one here, nor one deleted.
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

    /// The Host the list kept on this Mac came from.
    private var listedHostKey: String { "orzen.listedHost.\(id)" }

    private func saveConversations() {
        store.save(seq: seq, conversations: conversations)
    }

    /// The conversation on screen was deleted while this Mac was away, or is not on its Host at
    /// all: it leaves the list, its copy here goes, and the window leaves it.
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

    /// A conversation gone from the Host: its open state and its copy here go, and no page left
    /// open on it writes the copy back.
    private func forget(_ id: String) {
        opened[id] = nil
        removed.insert(id)
        store.remove(id)
    }

    /// Once a launch, with the list and the archived ones in: the copies of conversations not
    /// among them go.
    func sweepCopies() {
        guard !swept else { return }
        swept = true
        store.prune(keeping: Set(conversations.keys).union(opened.keys))
    }

    /// Keeps a conversation's items and where it was read here, for the next launch; not one the
    /// Host has deleted.
    func saveCopy(_ model: ConversationModel) {
        guard !removed.contains(model.id) else { return }
        store.save(model.snapshot, id: model.id)
    }

}
