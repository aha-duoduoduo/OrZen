import Foundation

public enum ConnectionState: Sendable, Equatable {
    case idle, connecting, connected
    case failed(String)
}

/// One WebSocket connection to a Host (`/v2/socket`). A machine can be reached several ways
/// (the local network, a tunnel): a known machine's routes are all asked at once and the first
/// that answers as it is used; one not known yet is tried route by route. Requests are matched to
/// replies by id; pushes go to the handlers. Parsing runs off the main thread, in arrival order.
/// A dropped connection reconnects with backoff, and `onConnected` runs again so the caller can
/// catch up. Connected by a later route, the earlier ones are asked again every minute, on
/// `recheck` and on new routes; the first that answers takes over.
@MainActor
public final class HostConnection {
    public private(set) var routes: [URL]
    /// The route in use, or the one being tried.
    public private(set) var url: URL
    /// Where that route's connections go: itself, or the local end of its tunnel.
    var address: URL
    /// The machine these routes lead to, once known; a route that answers as another is passed over.
    public var hostId: String?
    public private(set) var state: ConnectionState = .idle { didSet { onState?(state) } }
    public private(set) var hello: HelloResult?

    public var onState: ((ConnectionState) -> Void)?
    public var onConnected: (() -> Void)?
    public var onChanges: ((ChangeSet) -> Void)?
    public var onDelta: ((Delta) -> Void)?
    /// What an extension pushed: its name, the event and its data.
    public var onExtension: ((String, String, JSONValue?) -> Void)?
    /// The machine's own requests, in no conversation, as they now are.
    public var onRequests: (([Item]) -> Void)?
    /// The Host told what it now is: renamed, a new version, extensions come or gone.
    public var onHost: ((HostIdentity) -> Void)?
    /// There is no token, or the machine refused the one there is: the owner of this connection gets
    /// one (a device's certificate trades for one) and calls `connect` again. Unset, it is a failure.
    public var onRefused: (() -> Void)?

    let token: @Sendable () -> String?
    private let clientName: String
    let session = URLSession(configuration: .ephemeral)
    private var socket: URLSessionWebSocketTask?
    private var nextId = 1
    private var pending: [Int: CheckedContinuation<Data, Error>] = [:]
    /// Each call's time limit, called off when its answer comes: left to run, every call slept out
    /// its whole limit (a minute, half an hour for a move).
    private var limits: [Int: Task<Void, Never>] = [:]
    private var attempt = 0
    /// Which route the next try uses, for a machine not known yet.
    private var routeIndex = 0
    /// How many times no route answered, or the one that did failed: a caller waiting for an
    /// attempt to end sees this go up.
    public private(set) var failures = 0
    private var reconnectTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var probing: Task<Void, Never>?
    /// Asking the route whose machine it is, before handing it the token.
    private var vetting: Task<Void, Never>?
    /// A connection that stayed silent when checked: its routes asked meanwhile (`recheck`).
    private var rescue: Task<Void, Never>?
    /// The machine said it was going away (a restart, an update): until then, trying again shows
    /// as connecting, not as a failure.
    private var restartingUntil: ContinuousClock.Instant?

    /// The Host protocol versions this app speaks: the current one and the one before it.
    public static let protocols = 1...1

    /// A route of a machine not known yet that does not answer `hello` within this long is passed
    /// over for the next.
    private static let routeTimeout: Duration = .seconds(3)
    /// How long a route, and the machine behind it, is given to answer: a tunnel may still be finding
    /// its way, and a machine whose processor is taken answered in 4 to 20 seconds what it answers in
    /// a few milliseconds otherwise (2026-12-10; 3 seconds made both apps lose it).
    private nonisolated static let answerTimeout: Duration = .seconds(20)
    /// A restart takes 4 to 8 seconds (the Host's log, 2026-12-10).
    private static let restartGrace: Duration = .seconds(30)

    /// Opens a route of the `tailcat` scheme and returns the local address that carries it. The
    /// app sets this; the connection does not know how tunnels work.
    nonisolated(unsafe) public static var openTunnel: (@Sendable (URL) async throws -> URL)?

    /// The language the app shows, which the Host and the push service say their own words in.
    public nonisolated static var language: String { Bundle.main.preferredLocalizations.first ?? "zh-Hans" }

    public nonisolated static func isTunnel(_ route: URL) -> Bool { route.scheme == "tailcat" }

    public init(routes: [URL], clientName: String, token: @escaping @Sendable () -> String?) {
        precondition(!routes.isEmpty, "a machine needs a route")
        self.routes = routes
        url = routes[0]
        address = routes[0]
        self.clientName = clientName
        self.token = token
    }

    /// More routes learned while connected: the connection stays as it is, unless its route is gone;
    /// on a later route than the first, the earlier ones are tried now, as a new address may lead home.
    public func learn(routes next: [URL]) {
        guard !next.isEmpty, next != routes else { return }
        guard next.contains(url) else { return setRoutes(next) }
        routes = next
        routeIndex = 0
        guard socket != nil else { return }
        probing?.cancel()
        probing = nil
        tryEarlierRoutes()
    }

    /// New routes, from the settings: tried from the first, now.
    public func setRoutes(_ next: [URL]) {
        guard !next.isEmpty, next != routes else { return }
        reconnect(routes: next)
    }

    /// From the first route, now, with the token as it is now: new routes, or the machine paired
    /// again.
    public func reconnect(routes next: [URL]) {
        guard !next.isEmpty else { return }
        routes = next
        disconnect()
        attempt = 0
        routeIndex = 0
        connect()
    }

    /// The token could not be had: shown, and tried again later as any failure is.
    public func refused(_ reason: String) {
        state = .failed(reason)
        scheduleReconnect()
    }

    public func connect() {
        guard socket == nil, vetting == nil else { return }
        reconnectTask?.cancel()
        guard let token = token(), !token.isEmpty else {
            if let onRefused {
                state = .connecting
                return onRefused()
            }
            state = .failed(String(localized: "没有这台主机的令牌", bundle: .module))
            scheduleReconnect()
            return
        }
        state = .connecting
        guard let hostId else { return connectInOrder(token: token) }
        probing?.cancel()
        probing = nil
        // Every route at once, the tunnel's too, and the first that answers as this machine is used:
        // asked one after another, a phone away from where it was paired waited out each address it
        // had kept before the tunnel (2026-12-07). The token goes only to
        // the machine it belongs to: on another network the same address may be someone else's,
        // which `hello` would tell only after being handed it.
        let routes = self.routes
        vetting = Task { [weak self] in
            let answers = Self.answers(routes, hostId: hostId)
            var failure = String(localized: "连不上这个地址", bundle: .module)
            for await answer in answers.stream {
                guard let local = answer.local else {
                    failure = answer.failure ?? failure
                    continue
                }
                answers.cancel()
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.url = answer.route
                self.address = local
                self.open(token: token)
                // Through the tunnel: the local ones are asked on, and one that answers takes over.
                if Self.isTunnel(answer.route) { self.tryEarlierRoutes() }
                return
            }
            answers.cancel()
            guard let self, !Task.isCancelled else { return }
            self.vetting = nil
            self.routeFailed(HostErrorBody(code: "offline", message: failure))
        }
    }

    /// A machine not known yet, as one being added: its routes one after another, each handed the token.
    private func connectInOrder(token: String) {
        url = routes[min(routeIndex, routes.count - 1)]
        address = url
        guard Self.isTunnel(url) else { return open(token: token) }
        let route = url
        vetting = Task { [weak self] in
            do {
                guard let open = Self.openTunnel else { throw URLError(.unsupportedURL) }
                let local = try await open(route)
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.address = local
                self.open(token: token)
            } catch {
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.routeFailed(error)
            }
        }
    }

    /// One route's answer to whether it leads to the machine: the address that carries it, the
    /// tunnel's local end for one through it, or why not.
    public struct Answer: Sendable {
        public var route: URL
        public var local: URL?
        public var failure: String?
    }

    /// Every route asked at once whether it leads to the machine `hostId`, by its health check,
    /// which names the machine and asks no token; the answers as they come. `cancel` calls off the
    /// ones still out.
    public nonisolated static func answers(_ routes: [URL], hostId: String) -> (stream: AsyncStream<Answer>, cancel: @Sendable () -> Void) {
        let (stream, continuation) = AsyncStream.makeStream(of: Answer.self)
        let asking = routes.map { route in
            Task {
                do {
                    continuation.yield(Answer(route: route, local: try await probe(route, hostId: hostId)))
                } catch {
                    continuation.yield(Answer(route: route, failure: describe(error, response: nil)))
                }
            }
        }
        Task {
            for task in asking { await task.value }
            continuation.finish()
        }
        return (stream, {
            for task in asking { task.cancel() }
            continuation.finish()
        })
    }

    private nonisolated static func probe(_ route: URL, hostId: String) async throws -> URL {
        var local = route
        if isTunnel(route) {
            guard let open = openTunnel else { throw URLError(.unsupportedURL) }
            local = try await open(route)
        }
        if let refusal = await refusal(of: local, for: hostId) { throw refusal }
        return local
    }

    /// Why a route is not this machine's, asked without the token; nil when it is.
    private nonisolated static func refusal(of route: URL, for hostId: String) async -> Error? {
        guard var parts = URLComponents(url: route, resolvingAgainstBaseURL: false) else { return URLError(.badURL) }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = "/healthz"
        parts.query = nil
        guard let health = parts.url else { return URLError(.badURL) }
        var request = URLRequest(url: health)
        request.timeoutInterval = TimeInterval(answerTimeout.components.seconds)
        do {
            let (data, _) = try await URLSession.shared.data(for: request)
            struct Health: Decodable { var id: String }
            if (try? JSONDecoder().decode(Health.self, from: data))?.id == hostId { return nil }
            return HostErrorBody(code: "invalid", message: String(localized: "这个地址连到了另一台主机", bundle: .module))
        } catch {
            return error
        }
    }

    /// No route answered, or the one that did then failed. A machine not known yet goes on to its next
    /// route at once; after the last, or for a known one, a pause, then all again.
    private func routeFailed(_ error: Error, response: URLResponse? = nil) {
        if hostId == nil, routeIndex + 1 < routes.count {
            routeIndex += 1
            connect()
            return
        }
        routeIndex = 0
        failures += 1
        if let until = restartingUntil, until > .now { return scheduleReconnect() }
        restartingUntil = nil
        state = .failed(Self.describe(error, response: response))
        scheduleReconnect()
    }

    /// `quietly`: taking over from a connection that works, which shows as it is meanwhile.
    private func open(token: String, quietly: Bool = false) {
        var request = URLRequest(url: address)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 << 20
        self.socket = socket
        if !quietly { state = .connecting }
        socket.resume()
        receive(on: socket)
        Task {
            do {
                let data = try await self.call("hello", ["client": .string(clientName), "language": .string(Self.language)], timeout: self.hostId == nil && !Self.isTunnel(self.url) ? Self.routeTimeout : Self.answerTimeout)
                let hello = try await Task.detached { try JSONDecoder().decode(ResultEnvelope<HelloResult>.self, from: data).result }.value
                guard self.socket === socket else { return }
                if let expected = self.hostId, expected != hello.host.id {
                    throw HostErrorBody(code: "invalid", message: String(localized: "这个地址连到了另一台主机", bundle: .module))
                }
                guard Self.protocols.contains(hello.host.protocol) else {
                    throw HostErrorBody(code: "version", message: hello.host.protocol < Self.protocols.lowerBound
                        ? String(localized: "这台主机的 Host 需要更新", bundle: .module)
                        : String(localized: "OrZen 需要更新", bundle: .module))
                }
                self.hostId = hello.host.id
                self.hello = hello
                self.attempt = 0
                self.routeIndex = 0
                self.restartingUntil = nil
                self.state = .connected
                self.startPing(socket)
                self.onConnected?()
            } catch {
                self.drop(socket, error)
            }
        }
    }

    public func disconnect() {
        reconnectTask?.cancel()
        restartingUntil = nil
        probing?.cancel()
        probing = nil
        vetting?.cancel()
        vetting = nil
        if let socket { drop(socket, CancellationError(), reconnect: false) }
        state = .idle
    }

    /// After the Mac wakes, the network changes or the app comes to the front, a connection that
    /// looks open may be dead, and a route tried first may answer again (home Wi-Fi after
    /// Tailscale): checked now, not at the next ping. One not connected tries again now, an attempt
    /// under way starting over: its routes were asked before the change. One silent for 2 seconds
    /// may be dead or its machine busy: its routes are asked while its answer is still awaited, and
    /// whichever comes first decides.
    public func recheck() {
        guard let socket else {
            guard state != .idle else { return }
            reconnectTask?.cancel()
            vetting?.cancel()
            vetting = nil
            attempt = 0
            routeIndex = 0
            connect()
            return
        }
        guard state == .connected else { return }
        let silent = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.askRoutes(silent: socket)
        }
        socket.sendPing { [weak self] error in
            silent.cancel()
            Task { @MainActor in
                guard let self, self.socket === socket else { return }
                self.rescue?.cancel()
                self.rescue = nil
                if let error { self.drop(socket, error) }
            }
        }
        tryEarlierRoutes()
    }

    /// The connection in use stayed silent when checked: every route is asked, and the first that
    /// answers as this machine takes over quietly; none answering, it is dropped.
    private func askRoutes(silent socket: URLSessionWebSocketTask) {
        guard self.socket === socket, rescue == nil else { return }
        guard let hostId else { return drop(socket, URLError(.timedOut)) }
        let routes = self.routes
        rescue = Task { [weak self] in
            let answers = Self.answers(routes, hostId: hostId)
            for await answer in answers.stream {
                guard let local = answer.local else { continue }
                answers.cancel()
                guard let self, !Task.isCancelled, self.socket === socket else { return }
                self.rescue = nil
                self.takeOver(answer.route, local)
                return
            }
            answers.cancel()
            guard let self, !Task.isCancelled, self.socket === socket else { return }
            self.rescue = nil
            self.drop(socket, URLError(.timedOut))
        }
    }

    /// Connected by a later route: the earlier ones are asked quietly, all at once, and the first
    /// that answers as this machine takes over; none answering, nothing shows.
    private func tryEarlierRoutes() {
        guard probing == nil, let hostId, let index = routes.firstIndex(of: url), index > 0 else { return }
        let current = url
        let earlier = Array(routes.prefix(index))
        probing = Task { [weak self] in
            let answers = Self.answers(earlier, hostId: hostId)
            for await answer in answers.stream {
                guard let local = answer.local else { continue }
                answers.cancel()
                guard let self, !Task.isCancelled else { return }
                self.probing = nil
                if self.url == current { self.takeOver(answer.route, local) }
                return
            }
            answers.cancel()
            guard !Task.isCancelled else { return }
            self?.probing = nil
        }
    }

    /// An earlier route that answered takes the place of the one in use.
    private func takeOver(_ route: URL, _ local: URL) {
        guard let token = token(), !token.isEmpty else { return }
        let quietly = state == .connected
        if let socket { drop(socket, CancellationError(), reconnect: false) }
        url = route
        address = local
        attempt = 0
        open(token: token, quietly: quietly)
    }

    /// Connects, waits for the first outcome and closes again for good: the Host's `hello`, or why
    /// the last route failed. For a machine's routes before it is added. Called off, it ends at once.
    public func connectOnce() async throws -> HelloResult {
        defer {
            disconnect()
            session.invalidateAndCancel()
        }
        let first = FirstOutcome()
        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { (waiting: CheckedContinuation<Result<HelloResult, HostErrorBody>, Never>) in
                first.waiting = waiting
                guard !Task.isCancelled else { return first.settle(.failure(FirstOutcome.calledOff)) }
                onState = { [weak self] state in
                    switch state {
                    case .connected:
                        guard let hello = self?.hello else { return }
                        first.settle(.success(hello))
                    case .failed(let reason): first.settle(.failure(HostErrorBody(code: "offline", message: reason)))
                    default: break
                    }
                }
                connect()
            }
        } onCancel: {
            Task { @MainActor in first.settle(.failure(FirstOutcome.calledOff)) }
        }
        return try outcome.get()
    }

    /// What `connectOnce` waits for, taken once: the state it reaches, or being called off.
    @MainActor private final class FirstOutcome {
        static let calledOff = HostErrorBody(code: "cancelled", message: String(localized: "已取消", bundle: .module))
        var waiting: CheckedContinuation<Result<HelloResult, HostErrorBody>, Never>?

        func settle(_ outcome: Result<HelloResult, HostErrorBody>) {
            waiting?.resume(returning: outcome)
            waiting = nil
        }
    }

    /// Sends a method call and decodes `result` as `T`.
    public func request<T: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue] = [:]) async throws -> T {
        let started = ContinuousClock.now
        let data = try await call(method, params)
        let replied = ContinuousClock.now
        let value = try await Task.detached(priority: .userInitiated) {
            try JSONDecoder().decode(ResultEnvelope<T>.self, from: data).result
        }.value
        onTiming?(method, data.count, replied - started, ContinuousClock.now - replied)
        return value
    }

    /// Method, reply size, time to the reply, time to decode it.
    public var onTiming: ((String, Int, Duration, Duration) -> Void)?

    /// A call whose result is not needed; `timeout` for one that takes long, such as moving a
    /// conversation with its files to another machine.
    public func send(_ method: String, _ params: [String: JSONValue] = [:], timeout: Duration = .seconds(60)) async throws {
        _ = try await call(method, params, timeout: timeout)
    }

    private func call(_ method: String, _ params: [String: JSONValue], timeout: Duration = .seconds(60)) async throws -> Data {
        guard let socket else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台主机", bundle: .module)) }
        let id = nextId
        nextId += 1
        let body = try JSONEncoder().encode(Outgoing(id: id, method: method, params: .object(params)))
        // A caller that gives up (a search the user typed past) stops waiting at once; the reply,
        // when it comes, is let go.
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending[id] = continuation
                socket.send(.string(String(decoding: body, as: UTF8.self))) { [weak self] error in
                    guard let error else { return }
                    Task { @MainActor in self?.settle(id)?.resume(throwing: error) }
                }
                limits[id] = Task { [weak self] in
                    try? await Task.sleep(for: timeout)
                    guard !Task.isCancelled else { return }
                    self?.settle(id)?.resume(throwing: HostErrorBody(code: "timeout", message: String(localized: "主机没有回应", bundle: .module)))
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.settle(id)?.resume(throwing: CancellationError()) }
        }
    }

    private func receive(on socket: URLSessionWebSocketTask) {
        Task { [weak self] in
            while true {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch {
                    self?.drop(socket, error)
                    return
                }
                let data: Data
                switch message {
                case .data(let value): data = value
                case .string(let value): data = Data(value.utf8)
                @unknown default: continue
                }
                let incoming = await Task.detached(priority: .userInitiated) { Incoming.parse(data) }.value
                guard let self, self.socket === socket else { return }
                self.handle(incoming)
            }
        }
    }

    private func handle(_ incoming: Incoming) {
        switch incoming {
        case .reply(let id, let data): settle(id)?.resume(returning: data)
        case .error(let id, let error): settle(id)?.resume(throwing: error)
        case .changes(let changes): onChanges?(changes)
        case .delta(let delta): onDelta?(delta)
        case .pushed(let pushed): onExtension?(pushed.name, pushed.event, pushed.data)
        // Extensions came, went or loaded again, or the Host took on a version without a restart.
        case .host(let host, let methods):
            hello?.host = host
            hello?.methods = methods
            onHost?(host)
        case .requests(let requests): onRequests?(requests)
        case .other: break
        }
    }

    /// A call answered, failed or out of time: taken off, its time limit with it.
    private func settle(_ id: Int) -> CheckedContinuation<Data, Error>? {
        limits.removeValue(forKey: id)?.cancel()
        return pending.removeValue(forKey: id)
    }

    private func drop(_ socket: URLSessionWebSocketTask, _ error: Error, reconnect: Bool = true) {
        guard self.socket === socket else { return }
        let neverAnswered = state == .connecting
        let wasConnected = state == .connected
        // The Host closes every connection with 1001 when it stops (`HostServer.close`).
        if wasConnected, socket.closeCode == .goingAway { restartingUntil = .now + Self.restartGrace }
        socket.cancel(with: .goingAway, reason: nil)
        self.socket = nil
        pingTask?.cancel()
        rescue?.cancel()
        rescue = nil
        let failure = HostErrorBody(code: "offline", message: String(localized: "连接断开了", bundle: .module))
        for continuation in pending.values { continuation.resume(throwing: failure) }
        pending.removeAll()
        for limit in limits.values { limit.cancel() }
        limits.removeAll()
        guard reconnect else { return }
        if let onRefused, (socket.response as? HTTPURLResponse)?.statusCode == 401 {
            state = .connecting
            return onRefused()
        }
        if neverAnswered { return routeFailed(error, response: socket.response) }
        // One that was working dropped (sleep, the network, the Host restarting): tried again
        // quietly. A failure shows once trying again fails too.
        routeIndex = 0
        state = wasConnected ? .connecting : .failed(Self.describe(error, response: socket.response))
        scheduleReconnect()
    }

    /// Why a connection failed, in words a person can act on.
    nonisolated static func describe(_ error: Error, response: URLResponse?) -> String {
        if let status = (response as? HTTPURLResponse)?.statusCode, status == 401 || status == 403 { return String(localized: "令牌不对", bundle: .module) }
        if let body = error as? HostErrorBody { return body.message }
        if (error as NSError).domain == NSPOSIXErrorDomain { return String(localized: "连接断开了", bundle: .module) }
        switch (error as? URLError)?.code {
        case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed: return String(localized: "连不上这个地址", bundle: .module)
        case .timedOut: return String(localized: "主机没有回应", bundle: .module)
        case .notConnectedToInternet, .networkConnectionLost: return String(localized: "网络断开了", bundle: .module)
        default: return error.localizedDescription
        }
    }

    private func scheduleReconnect() {
        let delays: [Double] = [0.5, 1, 2, 5, 10]
        let delay = restartingUntil == nil ? delays[min(attempt, delays.count - 1)] : 1
        attempt += 1
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    /// A ping every 20 seconds finds a connection that died without closing (sleep, network
    /// change); every third, connected by a later route, the earlier ones are tried.
    private func startPing(_ socket: URLSessionWebSocketTask) {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            var count = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                guard !Task.isCancelled else { return }
                socket.sendPing { error in
                    guard let error else { return }
                    Task { @MainActor in self?.drop(socket, error) }
                }
                count += 1
                if count % 3 == 0 { self?.tryEarlierRoutes() }
            }
        }
    }
}

private struct Outgoing: Encodable {
    var id: Int
    var method: String
    var params: JSONValue
}

private struct ResultEnvelope<T: Decodable>: Decodable { var result: T }


/// A message from the Host: a reply, a failed call, or something pushed.
enum Incoming: Sendable {
    case reply(Int, Data)
    case error(Int, HostErrorBody)
    case changes(ChangeSet)
    case delta(Delta)
    case pushed(Pushed)
    case host(HostIdentity, [String])
    /// The machine's own requests as they now are (`requests.list`).
    case requests([Item])
    case other

    struct Pushed: Decodable, Sendable {
        var name: String
        var event: String
        var data: JSONValue?
    }

    private struct Offered: Decodable {
        var host: HostIdentity
        var methods: [String]
    }

    private struct Envelope: Decodable {
        var id: Int?
        var type: String?
        var error: HostErrorBody?
    }

    static func parse(_ data: Data) -> Incoming {
        let decoder = JSONDecoder()
        guard let envelope = try? decoder.decode(Envelope.self, from: data) else { return .other }
        if let id = envelope.id {
            if let error = envelope.error { return .error(id, error) }
            return .reply(id, data)
        }
        switch envelope.type {
        case "changes": return (try? decoder.decode(ChangeSet.self, from: data)).map(Incoming.changes) ?? .other
        case "delta": return (try? decoder.decode(Delta.self, from: data)).map(Incoming.delta) ?? .other
        case "extension": return (try? decoder.decode(Pushed.self, from: data)).map(Incoming.pushed) ?? .other
        case "host": return (try? decoder.decode(Offered.self, from: data)).map { Incoming.host($0.host, $0.methods) } ?? .other
        case "requests": return (try? decoder.decode(MachineRequests.self, from: data)).map { Incoming.requests($0.requests) } ?? .other
        default: return .other
        }
    }
}

/// The machine's own requests, as `requests.list` answers and the Host pushes them: request items
/// in no conversation.
public struct MachineRequests: Decodable, Sendable {
    public var requests: [Item]
}
