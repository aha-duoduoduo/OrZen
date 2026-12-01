import AppKit
import Observation
import OrZenKit

/// What the settings window shows of this Mac's Host, loaded when it opens: extensions and their
/// settings, paired devices, usage. Changes go to the Host at once, and the Host's answer is shown.
@MainActor @Observable
final class SettingsModel {
    /// The pages, in four groups: what is checked (usage, machines), the agents, the Host's
    /// optional features, this Mac's own. 材质 is opened from 通用 (2026-11-17). Pi's providers and
    /// extensions are on the agents' page, under Pi (2026-11-30).
    enum Section: String, CaseIterable, Identifiable {
        case usage, machine, agents, prompts, harness, extensions, general, materials
        var id: String { rawValue }

        static let groups: [(title: String, sections: [Section])] = [
            (String(localized: "概况"), [.usage, .machine]),
            (String(localized: "settings.agents", defaultValue: "Agent"), [.agents, .prompts, .harness]),
            (String(localized: "功能"), [.extensions]),
            (String(localized: "这台 Mac"), [.general])
        ]

        var title: String {
            switch self {
            case .usage: String(localized: "统计与用量")
            case .machine: String(localized: "设备与连接")
            case .agents: String(localized: "Harness 配置")
            case .prompts: String(localized: "全局提示词")
            case .harness: String(localized: "MCP 与 Skill")
            case .extensions: String(localized: "扩展")
            case .general: String(localized: "通用")
            case .materials: String(localized: "材质")
            }
        }

        var symbol: String {
            switch self {
            case .usage: "gauge.with.dots.needle.50percent"
            case .machine: StepSymbols.machines
            case .agents: "sparkle"
            case .prompts: "text.quote"
            case .harness: "square.stack.3d.up"
            case .extensions: "puzzlepiece.extension"
            case .general: StepSymbols.settings
            case .materials: "circle.lefthalf.filled"
            }
        }

        /// The page a page is opened from, highlighted in the list while it shows.
        var parent: Section? { self == .materials ? .general : nil }

        /// What is set per machine: the machine's tabs at the top bar's end.
        var perMachine: Bool { [.agents, .prompts, .extensions].contains(self) }
    }

    let app: AppModel
    var section = Section.usage
    /// The machine the extensions, usage and new-conversation sections show.
    var machineId = LocalHost.key { didSet { if machineId != oldValue { Task { await load() } } } }
    var extensions: [ExtensionInfo] = []
    /// The clients each host knows; one is listed once, whichever host told of it.
    var devices: [String: [DeviceInfo]] = [:]
    var usage: UsageSummary?
    /// Every machine asked has answered, or given up: no usage after it means none could be read.
    private(set) var usageAnswered = false
    /// The usage page adds up every machine; or shows the one chosen.
    var usageAllMachines = UserDefaults.standard.object(forKey: "orzen.usage.allMachines") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(usageAllMachines, forKey: "orzen.usage.allMachines")
            if usageAllMachines != oldValue { Task { await load() } }
        }
    }
    /// Pi's model templates; nil when the machine's Host does not have them.
    var appearance = AppearanceMode.saved { didSet { if appearance != oldValue { appearance.apply() } } }
    var error: String?
    /// Agents whose sign-in page waits to be approved, by machine.
    private var signingIn: Set<String> = []
    /// The machine whose extensions and usage are shown.
    private var loaded: String?

    init(app: AppModel) { self.app = app }

    var host: HostModel? { app.host(machineId) ?? app.hosts.first }

    /// The machines the usage page shows.
    var usageHosts: [HostModel] {
        usageAllMachines ? app.hosts.filter(\.isConnected) : host.map { [$0] } ?? []
    }

    /// The machines' usage added up as each answers. Answers for another choice of machines,
    /// made while they were on their way, are dropped.
    private func loadUsage() async {
        let hosts = usageHosts
        let params: [String: JSONValue] = ["timeZone": .string(TimeZone.current.identifier)]
        var summaries: [UsageSummary] = []
        await hosts.ask { try? await $0.request("usage.summary", params) as UsageSummary } answered: { _, summary in
            guard let summary, usageHosts.map(\.id) == hosts.map(\.id) else { return }
            summaries.append(summary)
            usage = UsageSummary.merged(summaries)
        }
        usageAnswered = true
    }

    /// Each machine's devices, as each answers.
    private func loadDevices() async {
        await app.hosts.filter(\.isConnected).ask { try? await $0.request("devices.list") as DevicesList } answered: { machine, list in
            if let list { devices[machine.id] = list.devices }
        }
    }

    /// The chosen machine's extensions, the machines' usage and devices, each shown as
    /// it comes: a machine that does not answer holds up none of the others.
    func load() async {
        guard let host else { return }
        let machine = host.id
        error = nil
        // A machine chosen while another one's answers are on their way: theirs are dropped, its
        // own are shown from the start, not the last one's under its name.
        if loaded != machine {
            extensions = []
            usage = nil
        }
        async let usage: Void = loadUsage()
        async let devices: Void = loadDevices()
        do {
            async let extensions: ExtensionsList = host.request("extensions.list")
            let list = try await extensions.extensions
            guard self.host?.id == machine else { return }
            self.extensions = list
            loaded = machine
        } catch {
            if self.host?.id == machine { self.error = error.localizedDescription }
        }
        _ = await (usage, devices)
    }

    // MARK: Extensions

    func setEnabled(_ name: String, _ enabled: Bool) {
        change(enabled ? "extensions.enable" : "extensions.disable", ["name": .string(name)])
    }

    func configure(_ name: String, _ key: String, _ value: JSONValue) {
        change("extensions.configure", ["name": .string(name), "values": .object([key: value])])
    }

    /// An option of how an agent runs on the machine; the agents are read again, as an option can
    /// change what the agent offers.
    func configure(agent: String, _ key: String, _ value: JSONValue) {
        guard let host else { return }
        Task {
            do {
                let _: JSONValue = try await host.request("agents.configure", ["agent": .string(agent), "values": .object([key: value])])
                host.refreshAgents()
            } catch {
                guard self.host?.id == host.id else { return }
                self.error = error.localizedDescription
            }
        }
    }

    /// Signs an agent in again: its sign-in page opens in the browser here, and the agents are
    /// read again until its sign-in changes or ten minutes have gone. On another device the
    /// machine's own request, over any composer, finishes it with the page's code.
    func signIn(agent: AgentInfo) {
        guard let host else { return }
        let key = "\(host.id) \(agent.id)"
        let before = agent.login
        signingIn.insert(key)
        Task {
            defer { signingIn.remove(key) }
            do {
                let started: LoginStart = try await host.request("login.start", ["agent": .string(agent.id)])
                if let page = URL(string: started.localUrl ?? started.url) { NSWorkspace.shared.open(page) }
                for _ in 0..<200 {
                    try await Task.sleep(for: .seconds(3))
                    host.refreshAgents()
                    if host.agents.first(where: { $0.id == agent.id })?.login != before { return }
                }
            } catch {
                guard self.host?.id == host.id else { return }
                self.error = error.localizedDescription
            }
        }
    }

    func isSigningIn(_ agent: AgentInfo) -> Bool {
        host.map { signingIn.contains("\($0.id) \(agent.id)") } ?? false
    }

    private func change(_ method: String, _ params: [String: JSONValue]) {
        guard let host else { return }
        Task {
            do {
                let list: ExtensionsList = try await host.request(method, params)
                guard self.host?.id == host.id else { return }
                extensions = list.extensions
            } catch {
                guard self.host?.id == host.id else { return }
                self.error = error.localizedDescription
            }
        }
    }

    // MARK: Devices

    /// This Mac can take devices out: it has the owner's key.
    var canRevoke: Bool { Owner.key != nil }

    /// Takes the device out of the owner's: every machine reached is told, and passes it on.
    func revoke(_ device: DeviceInfo) {
        Task {
            do {
                guard let revocation = try Owner.revocation(of: device.id) else { return }
                for host in app.hosts where host.isConnected {
                    let _: JSONValue? = try? await host.request("machines.revoke", ["revocation": revocation])
                }
                for id in devices.keys { devices[id]?.removeAll { $0.id == device.id } }
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    // MARK: Machines

    /// Tries the addresses with the host's main token, then adds the host, by its own name; it joins
    /// the owner's devices as it connects (`AppModel`). Returns why it could not, or nil.
    func addMachine(addresses: String, token: String) async -> String? {
        let routes = addresses.split(whereSeparator: { $0.isNewline || $0 == "," || $0 == " " }).map(String.init).filter { Route.url($0) != nil }
        let urls = routes.compactMap(Route.url)
        guard !urls.isEmpty else { return String(localized: "地址的格式不对") }
        let given = token.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let secret = given
            // Each route has a few seconds; a wrong token is refused at once.
            let hello = try await HostConnection(routes: urls, clientName: Device.clientName, token: { secret }).connectOnce()
            app.addMachine(name: hello.host.name, routes: routes, token: secret, hostId: hello.host.id)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    func openNotificationSettings() { Notifier.openSystemSettings() }
}

/// Where an agent's sign-in page is: `localUrl` finishes by itself on the machine itself.
private struct LoginStart: Decodable {
    var url: String
    var localUrl: String?
}
