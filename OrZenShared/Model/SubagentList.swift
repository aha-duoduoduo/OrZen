import OrZenKit

@MainActor
final class SubagentList {
    let host: HostModel
    let conversationId: String
    private(set) var entries: [AgentEntry] = []
    private(set) var running = 0
    /// Followed at least once: until then the list is not yet known, rather than empty.
    private(set) var loaded = false
    var onChange: (() -> Void)?
    private var nodes: [String: TaskNode] = [:]
    private var fetched: Set<String>?
    private var observing: Observing?

    init(host: HostModel, conversationId: String) {
        self.host = host
        self.conversationId = conversationId
    }

    func start() {
        guard observing == nil else { return }
        observing = Observing { [weak self] in self?.refresh() }
    }

    func stop() {
        observing?.cancel()
        observing = nil
        fetched = nil
    }

    private func refresh() {
        let found = Subagents.of(conversationId, on: host, nodes: nodes)
        fetchNodes(children: found.children)
        guard !loaded || found.entries != entries || found.running != running else { return }
        loaded = true
        entries = found.entries
        running = found.running
        onChange?()
    }

    private func fetchNodes(children: Set<String>) {
        guard !children.isEmpty, host.isConnected else { return }
        let key = children.union(host.conversations.values.filter { children.contains($0.id) }.map { "\($0.id)|\($0.status)" })
        guard fetched != key else { return }
        fetched = key
        Task { [weak self, host, conversationId] in
            let found = await host.subagents(of: conversationId)
            guard let self, self.observing != nil else { return }
            guard let tree = found else { return self.fetched = nil }
            self.nodes = Dictionary(tree.map { ($0.conversationId, $0) }, uniquingKeysWith: { first, _ in first })
            self.refresh()
        }
    }

    func stopAll() { host.stopSubagents(of: conversationId) }

    /// Its branch merged where it started, if that can be done cleanly; otherwise the files in the
    /// way, for the error shown.
    func merge(_ id: String) async throws -> [String] {
        let result = try await host.mergeSubagent(id)
        return result.merged ? [] : Array(result.conflicts.prefix(8))
    }
}
