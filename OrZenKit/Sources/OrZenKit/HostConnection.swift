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
    public private(set) var url: URL { didSet { if url != oldValue { patience = 1 } } }
    var address: URL
    public var hostId: String?
    /// The id this machine is known by apart from its answers, read again at each connection: the
    /// Mac's own Host, whose id changes with its data.
    public var knownId: (@Sendable () -> String?)?
    public private(set) var state: ConnectionState = .idle { didSet { onState?(state) } }
    public private(set) var hello: HelloResult?

    public var onState: ((ConnectionState) -> Void)?
    public var onConnected: (() -> Void)?
    public var onChanges: ((ChangeSet) -> Void)?
    public var onDelta: ((Delta) -> Void)?
    public var onExtension: ((String, String, JSONValue?) -> Void)?
    public var onRequests: (([Item]) -> Void)?
    /// A machine installed by a command from this Host's settings reported in (`machines.installs`).
    public var onInstalls: (() -> Void)?
    public var onHost: ((HostIdentity) -> Void)?
    public var onRefused: (() -> Void)?

    let token: @Sendable () -> String?
    private let clientName: String
    private let pins: HostPins
    let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var nextId = 1
    private var pending: [Int: CheckedContinuation<Data, Error>] = [:]
    private var limits: [Int: Task<Void, Never>] = [:]
    private var attempt = 0
    private var routeIndex = 0
    /// How many times no route answered, or the one that did failed: a caller waiting for an
    /// attempt to end sees this go up.
    public private(set) var failures = 0
    private var reconnectTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var probing: Task<Void, Never>?
    private var vetting: Task<Void, Never>?
    /// A connection that stayed silent when checked: its routes asked meanwhile (`recheck`).
    private var rescue: Task<Void, Never>?
    private var restartingUntil: ContinuousClock.Instant?
    /// When anything last came from the machine. `URLSession` does not tell of a long message on its
    /// way before all of it is here, its pongs waiting behind it (macOS 27.3, 2026-12-29).
    private var heard = ContinuousClock.now
    /// How many times the usual limit an answer is waited for on this route: twice as long each time
    /// one did not get through, as a line too slow for it would else begin it anew for ever.
    private var patience = 1

    public static let protocols = 1...1

    private static let routeTimeout: Duration = .seconds(3)
    var requestTimeout: Duration = .seconds(60)
    /// Longer than between two pings: a line not filled by an answer on its way has brought a pong.
    private static let silence: Duration = .seconds(25)
    /// How long an answer on its way may keep a connection that stays silent when checked.
    var underWayTimeout: Duration = .seconds(20)
    /// How long a route, and the machine behind it, is given to answer: a tunnel may still be finding
    /// its way, and a machine whose processor is taken answered in 4 to 20 seconds what it answers in
    /// a few milliseconds otherwise (2026-12-10; 3 seconds made both apps lose it).
    private nonisolated static let answerTimeout: Duration = .seconds(20)
    /// A restart takes 4 to 8 seconds (the Host's log, 2026-12-10).
    private static let restartGrace: Duration = .seconds(30)

    /// Opens a route of the `tailcat` scheme and returns the local address that carries it. The
    /// app sets this; the connection does not know how tunnels work.
    nonisolated(unsafe) public static var openTunnel: (@Sendable (URL) async throws -> URL)?

    public nonisolated static var language: String { Bundle.main.preferredLocalizations.first ?? "zh-Hans" }

    public nonisolated static func isTunnel(_ route: URL) -> Bool { route.scheme == "tailcat" }

    public init(routes: [URL], clientName: String, token: @escaping @Sendable () -> String?) {
        precondition(!routes.isEmpty, "a machine needs a route")
        self.routes = routes
        url = routes[0]
        address = routes[0]
        self.clientName = clientName
        self.token = token
        pins = HostPins()
        session = URLSession(configuration: .ephemeral, delegate: pins, delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    /// More routes learned while connected: the connection stays as it is, unless its route is gone;
    /// on a later route than the first, the earlier ones are tried now, as a new address may lead home.
    public func learn(routes next: [URL]) {
        guard !next.isEmpty, next != routes else { return }
        guard next.contains(url) else { return reconnect(routes: next) }
        routes = next
        routeIndex = 0
        guard socket != nil else { return }
        probing?.cancel()
        probing = nil
        tryEarlierRoutes()
    }

    public func reconnect(routes next: [URL]) {
        guard !next.isEmpty else { return }
        routes = next
        disconnect()
        attempt = 0
        routeIndex = 0
        connect()
    }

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
        if let known = knownId?() { hostId = known }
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
            let answers = Self.answers(routes, hostId: hostId, token: token)
            var failure: Error = URLError(.cannotConnectToHost)
            for await answer in answers.stream {
                guard let local = answer.local else {
                    failure = Self.telling(failure, answer.failure)
                    continue
                }
                answers.cancel()
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.url = answer.route
                self.reach(local, as: answer.key)
                self.open(token: token)
                if Self.isTunnel(answer.route) { self.tryEarlierRoutes() }
                return
            }
            answers.cancel()
            guard let self, !Task.isCancelled else { return }
            self.vetting = nil
            self.routeFailed(failure)
        }
    }

    private func connectInOrder(token: String) {
        url = routes[min(routeIndex, routes.count - 1)]
        address = url
        // Nothing to ask first: the address is this device's own.
        guard Self.isTunnel(url) || url.scheme == "wss" else { return open(token: token) }
        let route = url
        vetting = Task { [weak self] in
            do {
                let (local, key) = if Self.isTunnel(route) {
                    (try await Self.tunnel(route), nil as Data?)
                } else {
                    (route, try await HostTrust.check(route, hostId: nil, token: token, timeout: TimeInterval(Self.routeTimeout.components.seconds)).key)
                }
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.reach(local, as: key)
                self.open(token: token)
            } catch {
                guard let self, !Task.isCancelled else { return }
                self.vetting = nil
                self.routeFailed(error)
            }
        }
    }

    private func reach(_ local: URL, as key: Data?) {
        address = local
        pins.set(key, at: local)
    }

    struct Answer: Sendable {
        var route: URL
        var local: URL?
        /// The TLS key the machine showed is its own (`HostTrust`).
        var key: Data?
        var failure: Error?
    }

    nonisolated static func answers(_ routes: [URL], hostId: String, token: String?) -> (stream: AsyncStream<Answer>, cancel: @Sendable () -> Void) {
        let (stream, continuation) = AsyncStream.makeStream(of: Answer.self)
        let asking = routes.map { route in
            Task {
                do {
                    let local = isTunnel(route) ? try await tunnel(route) : route
                    let checked = try await HostTrust.check(local, hostId: hostId, token: token, timeout: TimeInterval(answerTimeout.components.seconds))
                    continuation.yield(Answer(route: route, local: local, key: checked.key))
                } catch {
                    continuation.yield(Answer(route: route, failure: error))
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

    /// Which of two routes' failures to show: what a machine that answered was found to be, before an
    /// address that led nowhere, which takes longest to tell.
    private nonisolated static func telling(_ one: Error, _ other: Error?) -> Error {
        func rank(_ error: Error) -> Int {
            switch (error as? HostErrorBody)?.code {
            case nil, "offline": 0
            case "version": 2
            default: 1
            }
        }
        guard let other else { return one }
        return rank(other) >= rank(one) ? other : one
    }

    private nonisolated static func tunnel(_ route: URL) async throws -> URL {
        guard let open = openTunnel else { throw URLError(.unsupportedURL) }
        return try await open(route)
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
                    throw HostTrust.otherMachine
                }
                guard Self.protocols.contains(hello.host.protocol) else {
                    throw HostErrorBody(code: "version", message: hello.host.protocol < Self.protocols.lowerBound
                        ? HostTrust.outdated.message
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
                if let error { self.drop(socket, error) } else { self.heard = .now }
            }
        }
        tryEarlierRoutes()
    }

    /// The connection in use stayed silent when checked: every route is asked, and the first that
    /// answers as this machine takes over quietly; none answering, it is dropped.
    private func askRoutes(silent socket: URLSessionWebSocketTask) {
        guard self.socket === socket, rescue == nil else { return }
        guard let hostId else { return drop(socket, URLError(.timedOut)) }
        let routes = self.routes, token = self.token()
        rescue = Task { [weak self] in
            let answers = Self.answers(routes, hostId: hostId, token: token)
            for await answer in answers.stream {
                guard let local = answer.local else { continue }
                answers.cancel()
                // The same way again leads no faster to an answer that may be on its way, and cuts it
                // off: on a slow relay, going to another app and back began it anew each time.
                if answer.route == self?.url { await self?.answered(within: self?.underWayTimeout ?? .zero) }
                guard let self, !Task.isCancelled, self.socket === socket else { return }
                self.rescue = nil
                self.takeOver(answer.route, local, answer.key)
                return
            }
            answers.cancel()
            guard let self, !Task.isCancelled, self.socket === socket else { return }
            self.rescue = nil
            self.drop(socket, URLError(.timedOut))
        }
    }

    private func tryEarlierRoutes() {
        guard probing == nil, let hostId, let index = routes.firstIndex(of: url), index > 0 else { return }
        let current = url, token = self.token()
        let earlier = Array(routes.prefix(index))
        probing = Task { [weak self] in
            let answers = Self.answers(earlier, hostId: hostId, token: token)
            for await answer in answers.stream {
                guard let local = answer.local else { continue }
                answers.cancel()
                // The one in use works: what is under way on it is answered there first. Cut off, an
                // answer the Host already had was told as not delivered (2026-12-22, a permission
                // allowed on the lock screen). Still busy after ten seconds, the next check tries again.
                await self?.answered(within: .seconds(10))
                guard let self, !Task.isCancelled else { return }
                self.probing = nil
                if self.url == current, self.pending.isEmpty || self.state != .connected { self.takeOver(answer.route, local, answer.key) }
                return
            }
            answers.cancel()
            guard !Task.isCancelled else { return }
            self?.probing = nil
        }
    }

    private func answered(within limit: Duration) async {
        let end = ContinuousClock.now + limit
        while !pending.isEmpty, ContinuousClock.now < end, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
    }

    private func takeOver(_ route: URL, _ local: URL, _ key: Data?) {
        guard let token = token(), !token.isEmpty else { return }
        let quietly = state == .connected
        if let socket { drop(socket, CancellationError(), reconnect: false) }
        url = route
        reach(local, as: key)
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

    @MainActor private final class FirstOutcome {
        static let calledOff = HostErrorBody(code: "cancelled", message: String(localized: "已取消", bundle: .module))
        var waiting: CheckedContinuation<Result<HelloResult, HostErrorBody>, Never>?

        func settle(_ outcome: Result<HelloResult, HostErrorBody>) {
            waiting?.resume(returning: outcome)
            waiting = nil
        }
    }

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

    public var onTiming: ((String, Int, Duration, Duration) -> Void)?

    public func send(_ method: String, _ params: [String: JSONValue] = [:], timeout: Duration? = nil) async throws {
        _ = try await call(method, params, timeout: timeout)
    }

    private func call(_ method: String, _ params: [String: JSONValue], timeout: Duration? = nil) async throws -> Data {
        guard let socket else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台主机", bundle: .module)) }
        let id = nextId
        nextId += 1
        let body = try JSONEncoder().encode(Outgoing(id: id, method: method, params: .object(params)))
        let limit = timeout ?? requestTimeout * patience
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending[id] = continuation
                socket.send(.string(String(decoding: body, as: UTF8.self))) { [weak self] error in
                    guard let error else { return }
                    Task { @MainActor in self?.settle(id)?.resume(throwing: error) }
                }
                limits[id] = Task { [weak self] in
                    try? await Task.sleep(for: limit)
                    guard !Task.isCancelled, let self else { return }
                    self.settle(id)?.resume(throwing: HostErrorBody(code: "timeout", message: String(localized: "主机没有回应", bundle: .module)))
                    guard timeout == nil, self.socket === socket, ContinuousClock.now - self.heard > min(Self.silence, limit / 2) else { return }
                    self.patience = min(self.patience * 2, 8)
                    self.drop(socket, URLError(.timedOut))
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
                self?.heard = .now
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
        case .host(let host, let methods):
            hello?.host = host
            hello?.methods = methods
            onHost?(host)
        case .requests(let requests): onRequests?(requests)
        case .installs: onInstalls?()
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
        case .cancelled, .serverCertificateUntrusted, .secureConnectionFailed: return HostTrust.unconfirmed.message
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

    private func startPing(_ socket: URLSessionWebSocketTask) {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            var count = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                guard !Task.isCancelled else { return }
                socket.sendPing { error in
                    Task { @MainActor in
                        if let error { self?.drop(socket, error) } else { self?.heard = .now }
                    }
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
    case requests([Item])
    case installs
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
        case "installs": return .installs
        default: return .other
        }
    }
}

public struct MachineRequests: Decodable, Sendable {
    public var requests: [Item]
}
