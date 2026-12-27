import Foundation
import JavaScriptCore
import os

public final class VoiceCustomRuntime: @unchecked Sendable {
    public static let shared = VoiceCustomRuntime()

    private static let logger = Logger(subsystem: "OrZen", category: "voice")
    private let jsQueue = DispatchQueue(label: "orzen.voice.jsc", qos: .userInitiated)
    private let idleTimeoutSeconds: TimeInterval

    private var resident: Resident?
    private var idleTimer: DispatchWorkItem?
    private var teardownAfterActive = false
    private var afterUtterance: [@Sendable () -> Void] = []

    private struct JSBox: @unchecked Sendable {
        let value: JSValue
    }

    final class Resident: @unchecked Sendable {
        let source: String
        let config: [String: String]
        let modelsDir: URL?
        let vm: JSVirtualMachine
        let context: JSContext
        let network: VoiceNativeNetwork
        let onnx: VoiceNativeONNXRegistry
        let timers: TimerRegistry
        let storage: VoiceStateStore
        var activeToken: Int = 0
        var utteranceActive = false
        var activeEmit: ((VoiceEvent) -> Void)?
        var finishGuard: DispatchWorkItem?
        var finishAsked = ContinuousClock.now

        init(source: String, config: [String: String], modelsDir: URL?, vm: JSVirtualMachine, context: JSContext, network: VoiceNativeNetwork, onnx: VoiceNativeONNXRegistry, timers: TimerRegistry, storage: VoiceStateStore) {
            self.source = source
            self.config = config
            self.modelsDir = modelsDir
            self.vm = vm
            self.context = context
            self.network = network
            self.onnx = onnx
            self.timers = timers
            self.storage = storage
        }

        func dispose(interruptReason: String? = nil) {
            finishGuard?.cancel()
            finishGuard = nil
            let pendingEmit = utteranceActive ? activeEmit : nil
            utteranceActive = false
            activeEmit = nil
            timers.cancelAll()
            network.invalidateAll()
            onnx.disposeAll()
            if let interruptReason {
                pendingEmit?(.failure(interruptReason))
            }
        }
    }

    final class TimerRegistry {
        private var nextID = 1
        private var items: [Int: DispatchWorkItem] = [:]

        func schedule(afterMs: Int, on queue: DispatchQueue, block: @escaping () -> Void) -> Int {
            let id = nextID
            nextID += 1
            let work = DispatchWorkItem { [weak self] in
                self?.items.removeValue(forKey: id)
                block()
            }
            items[id] = work
            queue.asyncAfter(deadline: .now() + .milliseconds(max(0, afterMs)), execute: work)
            return id
        }

        func cancel(_ id: Int) { items.removeValue(forKey: id)?.cancel() }

        func cancelAll() {
            let all = items.values
            items.removeAll()
            for item in all { item.cancel() }
        }
    }

    public init(idleTimeoutSeconds: TimeInterval = 120) {
        self.idleTimeoutSeconds = idleTimeoutSeconds
    }

    public static func inspect(source: String) throws -> VoiceCustomManifest {
        try VoiceCustomManifestParser.inspect(source: source)
    }

    /// Prewarms the service on a press so handshakes or model loading finish before the user starts speaking.
    public func prewarm(source: String, config: [String: String], storage: VoiceStateStore, modelsDir: URL? = nil) {
        jsQueue.async { [weak self] in
            guard let self else { return }
            if self.resident?.utteranceActive == true { return }
            self.cancelIdleTimer()
            guard let res = try? self.ensureResident(source: source, config: config, storage: storage, modelsDir: modelsDir) else { return }
            res.context.evaluateScript("__orzenRunPrewarm()")
            if !res.utteranceActive { self.scheduleIdleTimer() }
        }
    }

    public func teardown(reason: String = "识别已中断") {
        jsQueue.async { [weak self] in
            guard let self else { return }
            self.cancelIdleTimer()
            self.teardownAfterActive = false
            self.resident?.dispose(interruptReason: reason)
            self.resident = nil
            self.runAfterUtterance()
        }
    }

    /// Runs `work` once nothing is being listened to (at once, or as the utterance going on ends)
    /// with the service unloaded, so the next press loads what `work` put in place: an utterance
    /// begun with a version's script never reads the next version's files.
    public func replaceWhenIdle(_ work: @escaping @Sendable () -> Void) {
        jsQueue.async { [weak self] in
            guard let self else { return }
            if self.resident?.utteranceActive == true {
                self.afterUtterance.append(work)
                return
            }
            self.cancelIdleTimer()
            self.resident?.dispose()
            self.resident = nil
            work()
        }
    }

    private func runAfterUtterance() {
        let works = afterUtterance
        afterUtterance = []
        for work in works { work() }
    }

    /// Disposes immediately when idle, or defers disposal until the current utterance settles
    /// (used when entering background on iOS so an in-flight finish can complete first).
    public func teardownWhenIdle() {
        jsQueue.async { [weak self] in
            guard let self else { return }
            guard let res = self.resident else { return }
            if res.utteranceActive {
                self.teardownAfterActive = true
            } else {
                self.cancelIdleTimer()
                res.dispose()
                self.resident = nil
            }
        }
    }

    public func openSession(
        sampleRate: Double,
        manifest: VoiceCustomManifest,
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL? = nil,
        onEvent: @escaping VoiceEvent.Handler
    ) throws -> VoiceCustomSession {
        for field in manifest.fields where field.required {
            let value = (config[field.key] ?? field.defaultValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if value.isEmpty { throw VoiceServiceError("请先填写“\(field.label)”") }
        }
        let framer = try VoiceAudioFramer(inputSampleRate: sampleRate, spec: manifest.audio)
        return VoiceCustomSession(
            runtime: self, manifest: manifest, source: source,
            config: config, storage: storage, modelsDir: modelsDir, framer: framer, onEvent: onEvent
        )
    }

    func beginUtterance(
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL?,
        emit: @escaping @Sendable (VoiceEvent) -> Void,
        completion: @escaping @Sendable (Int, Error?) -> Void
    ) {
        jsQueue.async { [weak self] in
            guard let self else { return }
            self.cancelIdleTimer()
            self.teardownAfterActive = false
            do {
                let res = try self.ensureResident(source: source, config: config, storage: storage, modelsDir: modelsDir)
                if res.utteranceActive {
                    res.finishGuard?.cancel()
                    res.finishGuard = nil
                    let previousEmit = res.activeEmit
                    res.activeEmit = nil
                    res.utteranceActive = false
                    previousEmit?(.failure("识别已中断"))
                }
                res.activeToken += 1
                let token = res.activeToken
                res.utteranceActive = true
                res.activeEmit = emit
                res.context.evaluateScript("__orzenStartSession(\(token))")
                completion(token, nil)
            } catch {
                completion(0, error)
            }
        }
    }

    func sendAudioChunk(token: Int, chunk: VoiceEncodedChunk) {
        jsQueue.async { [weak self] in
            guard let self, let res = self.resident, res.activeToken == token else { return }
            let jsArg: JSValue
            switch chunk {
            case .pcm(let data):
                jsArg = VoiceJSBytes.makeUint8Array(data, in: res.context)
            case .opus(let packets):
                let array = JSValue(newArrayIn: res.context)!
                for (index, pkt) in packets.enumerated() {
                    array.setObject(VoiceJSBytes.makeUint8Array(pkt, in: res.context), atIndexedSubscript: index)
                }
                jsArg = array
            }
            res.context.objectForKeyedSubscript("__orzenPushAudio")?.call(withArguments: [token, jsArg])
        }
    }

    func finishUtterance(token: Int, wav: Data?) {
        jsQueue.async { [weak self] in
            guard let self, let res = self.resident, res.activeToken == token else { return }
            res.finishAsked = .now
            let wavArg: Any = wav.map { VoiceJSBytes.makeUint8Array($0, in: res.context) } ?? NSNull()
            res.context.objectForKeyedSubscript("__orzenFinishSession")?.call(withArguments: [token, wavArg])
            self.armFinishGuard(for: res, token: token, seconds: 30)
        }
    }

    private func armFinishGuard(for res: Resident, token: Int, seconds: Int) {
        res.finishGuard?.cancel()
        let guardTimer = DispatchWorkItem { [weak self] in
            guard let self, let current = self.resident, current.activeToken == token, let emit = current.activeEmit else { return }
            current.activeEmit = nil
            current.finishGuard = nil
            emit(.failure("识别超时"))
            self.utteranceEnded(token: token, keepAlive: false)
        }
        res.finishGuard = guardTimer
        jsQueue.asyncAfter(deadline: .now() + .seconds(seconds), execute: guardTimer)
    }

    func cancelUtterance(token: Int, keepAlive: Bool) {
        jsQueue.async { [weak self] in
            guard let self, let res = self.resident, res.activeToken == token else { return }
            res.activeEmit = nil
            res.context.objectForKeyedSubscript("__orzenCancelSession")?.call(withArguments: [token])
            self.utteranceEnded(token: token, keepAlive: keepAlive)
        }
    }

    private func utteranceEnded(token: Int, keepAlive: Bool) {
        guard let res = resident, res.activeToken == token, res.utteranceActive else { return }
        res.finishGuard?.cancel()
        res.finishGuard = nil
        res.activeEmit = nil
        res.utteranceActive = false
        let disposeNow = !keepAlive || teardownAfterActive || !afterUtterance.isEmpty
        teardownAfterActive = false
        if disposeNow {
            res.dispose()
            resident = nil
            runAfterUtterance()
        } else {
            scheduleIdleTimer()
        }
    }

    private func scheduleIdleTimer() {
        cancelIdleTimer()
        let work = DispatchWorkItem { [weak self] in
            guard let self, let res = self.resident, !res.utteranceActive else { return }
            res.dispose()
            self.resident = nil
        }
        idleTimer = work
        jsQueue.asyncAfter(deadline: .now() + idleTimeoutSeconds, execute: work)
    }

    private func cancelIdleTimer() {
        idleTimer?.cancel()
        idleTimer = nil
    }

    private func ensureResident(source: String, config: [String: String], storage: VoiceStateStore, modelsDir: URL?) throws -> Resident {
        if let resident, resident.source == source, resident.config == config, resident.modelsDir == modelsDir {
            return resident
        }
        resident?.dispose(interruptReason: "识别已中断")
        resident = nil

        guard let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else {
            throw VoiceServiceError("无法启动脚本引擎")
        }
        let network = VoiceNativeNetwork(jsQueue: jsQueue)
        let onnx = VoiceNativeONNXRegistry(modelsDir: modelsDir)
        let timers = TimerRegistry()
        let next = Resident(
            source: source, config: config, modelsDir: modelsDir,
            vm: vm, context: ctx, network: network, onnx: onnx, timers: timers, storage: storage
        )

        var evalError: String?
        ctx.exceptionHandler = { [weak self, weak next] _, exception in
            let msg = exception?.toString() ?? "脚本运行出错"
            evalError = msg
            if let next, next.utteranceActive, let emit = next.activeEmit {
                let tok = next.activeToken
                next.activeEmit = nil
                emit(.failure(msg))
                self?.utteranceEnded(token: tok, keepAlive: false)
            }
        }

        installBridges(in: ctx, resident: next, config: config, queue: jsQueue)
        ctx.evaluateScript(VoiceCustomShim.runtime)
        ctx.evaluateScript(source)
        if let evalError {
            next.dispose()
            throw VoiceServiceError(evalError)
        }
        let ok = ctx.evaluateScript("Boolean(__orzenResolveDefinition())")?.toBool() ?? false
        if !ok {
            next.dispose()
            throw VoiceServiceError("识别服务格式无效")
        }
        self.resident = next
        return next
    }

    func installBridges(
        in ctx: JSContext,
        resident: Resident,
        config: [String: String],
        queue: DispatchQueue,
        allowNetwork: Bool = true
    ) {
        ctx.setObject(config, forKeyedSubscript: "__nativeConfig" as NSString)

        let setTimer: @convention(block) (JSValue, Int) -> Int = { [weak resident] callback, ms in
            guard let resident else { return 0 }
            return resident.timers.schedule(afterMs: ms, on: queue) { callback.call(withArguments: []) }
        }
        let clearTimer: @convention(block) (Int) -> Void = { [weak resident] id in resident?.timers.cancel(id) }
        ctx.setObject(setTimer, forKeyedSubscript: "__nativeSetTimeout" as NSString)
        ctx.setObject(clearTimer, forKeyedSubscript: "__nativeClearTimeout" as NSString)

        let storageGet: @convention(block) (String) -> Any = { [weak resident] key in
            if let value = resident?.storage.read(key) { return value }
            return NSNull()
        }
        let storageSet: @convention(block) (String, String) -> Void = { [weak resident] key, value in resident?.storage.write(value, for: key) }
        let storageRemove: @convention(block) (String) -> Void = { [weak resident] key in resident?.storage.remove(key) }
        ctx.setObject(storageGet, forKeyedSubscript: "__nativeStorageGet" as NSString)
        ctx.setObject(storageSet, forKeyedSubscript: "__nativeStorageSet" as NSString)
        ctx.setObject(storageRemove, forKeyedSubscript: "__nativeStorageRemove" as NSString)

        let utf8Encode: @convention(block) (String) -> JSValue = { str in
            guard let cur = JSContext.current() else { return JSValue() }
            return VoiceJSBytes.makeUint8Array(Data(str.utf8), in: cur)
        }
        let utf8Decode: @convention(block) (JSValue) -> String = { val in
            guard let data = VoiceJSBytes.readData(from: val) else { return "" }
            return String(decoding: data, as: UTF8.self)
        }
        let base64Encode: @convention(block) (JSValue) -> String = { val in
            (VoiceJSBytes.readData(from: val) ?? Data()).base64EncodedString()
        }
        let base64Decode: @convention(block) (String) -> JSValue = { str in
            guard let cur = JSContext.current() else { return JSValue() }
            return VoiceJSBytes.makeUint8Array(Data(base64Encoded: str) ?? Data(), in: cur)
        }
        let hexEncode: @convention(block) (JSValue, Bool) -> String = { val, upper in
            let data = VoiceJSBytes.readData(from: val) ?? Data()
            let fmt = upper ? "%02X" : "%02x"
            return data.map { String(format: fmt, $0) }.joined()
        }
        let hexDecode: @convention(block) (String) -> JSValue = { str in
            guard let cur = JSContext.current() else { return JSValue() }
            var out = Data()
            let chars = Array(str)
            var i = 0
            while i + 1 < chars.count {
                if let byte = UInt8(String(chars[i...i + 1]), radix: 16) { out.append(byte) }
                i += 2
            }
            return VoiceJSBytes.makeUint8Array(out, in: cur)
        }
        ctx.setObject(utf8Encode, forKeyedSubscript: "__nativeUtf8Encode" as NSString)
        ctx.setObject(utf8Decode, forKeyedSubscript: "__nativeUtf8Decode" as NSString)
        ctx.setObject(base64Encode, forKeyedSubscript: "__nativeBase64Encode" as NSString)
        ctx.setObject(base64Decode, forKeyedSubscript: "__nativeBase64Decode" as NSString)
        ctx.setObject(hexEncode, forKeyedSubscript: "__nativeHexEncode" as NSString)
        ctx.setObject(hexDecode, forKeyedSubscript: "__nativeHexDecode" as NSString)

        let hashFn: @convention(block) (String, JSValue) -> JSValue = { alg, val in
            guard let cur = JSContext.current(), let data = VoiceJSBytes.readData(from: val),
                  let digest = VoiceJSCryptoAndZlib.hash(algorithm: alg, data: data) else {
                return JSValue(nullIn: JSContext.current())
            }
            return VoiceJSBytes.makeUint8Array(digest, in: cur)
        }
        let hmacFn: @convention(block) (String, JSValue, JSValue) -> JSValue = { alg, keyVal, dataVal in
            guard let cur = JSContext.current(), let key = VoiceJSBytes.readData(from: keyVal),
                  let data = VoiceJSBytes.readData(from: dataVal),
                  let mac = VoiceJSCryptoAndZlib.hmac(algorithm: alg, key: key, data: data) else {
                return JSValue(nullIn: JSContext.current())
            }
            return VoiceJSBytes.makeUint8Array(mac, in: cur)
        }
        let randomBytesFn: @convention(block) (Int) -> JSValue = { n in
            guard let cur = JSContext.current() else { return JSValue() }
            return VoiceJSBytes.makeUint8Array(VoiceJSCryptoAndZlib.randomBytes(count: n), in: cur)
        }
        let randomUUIDFn: @convention(block) () -> String = { UUID().uuidString.lowercased() }
        ctx.setObject(hashFn, forKeyedSubscript: "__nativeHash" as NSString)
        ctx.setObject(hmacFn, forKeyedSubscript: "__nativeHmac" as NSString)
        ctx.setObject(randomBytesFn, forKeyedSubscript: "__nativeRandomBytes" as NSString)
        ctx.setObject(randomUUIDFn, forKeyedSubscript: "__nativeRandomUUID" as NSString)

        let zlibOp: @convention(block) (String, JSValue) -> JSValue = { op, val in
            guard let cur = JSContext.current(), let data = VoiceJSBytes.readData(from: val) else {
                return JSValue(nullIn: JSContext.current())
            }
            let out: Data? = switch op {
            case "gzip": VoiceJSCryptoAndZlib.gzipCompress(data)
            case "gunzip": VoiceJSCryptoAndZlib.gzipDecompress(data)
            case "deflate": VoiceJSCryptoAndZlib.deflateRaw(data)
            case "inflate": VoiceJSCryptoAndZlib.inflateRaw(data)
            case "zlibCompress": VoiceJSCryptoAndZlib.zlibCompress(data)
            case "zlibDecompress": VoiceJSCryptoAndZlib.zlibDecompress(data)
            default: nil
            }
            guard let out else { return JSValue(nullIn: cur) }
            return VoiceJSBytes.makeUint8Array(out, in: cur)
        }
        ctx.setObject(zlibOp, forKeyedSubscript: "__nativeZlib" as NSString)

        if allowNetwork {
            installNetworkBridges(in: ctx, resident: resident)
        }
        resident.onnx.install(in: ctx)
    }

    private func installNetworkBridges(in ctx: JSContext, resident: Resident) {
        let httpReq: @convention(block) (JSValue, JSValue, JSValue) -> Int = { [weak resident] opts, resolve, reject in
            guard let resident else { return 0 }
            let url = Self.optionalString(opts.forProperty("url")) ?? ""
            let method = Self.optionalString(opts.forProperty("method")) ?? "GET"
            let timeoutMs = Self.optionalPositiveInt(opts.forProperty("timeoutMs")) ?? 15_000
            let headers = Self.stringDict(opts.forProperty("headers"))
            let bodyVal = opts.forProperty("body")
            let body: Data? = (bodyVal == nil || bodyVal!.isUndefined || bodyVal!.isNull) ? nil : VoiceJSBytes.readData(from: bodyVal)

            let resBox = JSBox(value: resolve)
            let rejBox = JSBox(value: reject)
            return resident.network.httpRequest(url: url, method: method, headers: headers, body: body, timeoutMs: timeoutMs) { [weak resident] result in
                guard let resident else { return }
                switch result {
                case .success(let resp):
                    let obj = JSValue(newObjectIn: resident.context)!
                    obj.setObject(resp.status, forKeyedSubscript: "status" as NSString)
                    obj.setObject(resp.headers, forKeyedSubscript: "headers" as NSString)
                    obj.setObject(VoiceJSBytes.makeUint8Array(resp.body, in: resident.context), forKeyedSubscript: "body" as NSString)
                    resBox.value.call(withArguments: [obj])
                case .failure(let error):
                    rejBox.value.call(withArguments: [(error as? VoiceServiceError)?.message ?? error.localizedDescription])
                }
            }
        }
        let httpCancel: @convention(block) (Int) -> Void = { [weak resident] id in resident?.network.cancelHTTP(id) }
        ctx.setObject(httpReq, forKeyedSubscript: "__nativeHttpRequest" as NSString)
        ctx.setObject(httpCancel, forKeyedSubscript: "__nativeHttpCancel" as NSString)

        let wsConnect: @convention(block) (JSValue, JSValue, JSValue, JSValue, JSValue) -> Int = { [weak resident] opts, resolve, reject, onMsg, onClose in
            guard let resident else { return 0 }
            let url = Self.optionalString(opts.forProperty("url")) ?? ""
            let timeoutMs = Self.optionalPositiveInt(opts.forProperty("timeoutMs")) ?? 10_000
            let headers = Self.stringDict(opts.forProperty("headers"))
            let protocols = Self.stringArray(opts.forProperty("protocols"))

            let resBox = JSBox(value: resolve)
            let rejBox = JSBox(value: reject)
            let msgBox = JSBox(value: onMsg)
            let closeBox = JSBox(value: onClose)
            return resident.network.wsConnect(
                url: url, headers: headers, protocols: protocols, timeoutMs: timeoutMs,
                onOpen: { result in
                    switch result {
                    case .success(let info): resBox.value.call(withArguments: [info.id, info.selectedProtocol ?? NSNull()])
                    case .failure(let error): rejBox.value.call(withArguments: [(error as? VoiceServiceError)?.message ?? error.localizedDescription])
                    }
                },
                onMessage: { [weak resident] isBinary, data, text in
                    guard let resident else { return }
                    if isBinary, let data {
                        msgBox.value.call(withArguments: ["binary", VoiceJSBytes.makeUint8Array(data, in: resident.context)])
                    } else {
                        msgBox.value.call(withArguments: ["text", text ?? ""])
                    }
                },
                onClose: { code, reason in closeBox.value.call(withArguments: [code, reason ?? ""]) }
            )
        }
        let wsSend: @convention(block) (Int, JSValue, JSValue, JSValue) -> Void = { [weak resident] id, payload, resolve, reject in
            guard let resident else { return }
            let isString = payload.isString
            let resBox = JSBox(value: resolve)
            let rejBox = JSBox(value: reject)
            resident.network.wsSend(id: id, data: isString ? nil : VoiceJSBytes.readData(from: payload), text: isString ? payload.toString() : nil) { error in
                if let error { rejBox.value.call(withArguments: [error.localizedDescription]) } else { resBox.value.call(withArguments: []) }
            }
        }
        let wsClose: @convention(block) (Int, Int, String) -> Void = { [weak resident] id, code, reason in
            resident?.network.wsClose(id: id, code: code, reason: reason.isEmpty ? nil : reason)
        }
        ctx.setObject(wsConnect, forKeyedSubscript: "__nativeWsConnect" as NSString)
        ctx.setObject(wsSend, forKeyedSubscript: "__nativeWsSend" as NSString)
        ctx.setObject(wsClose, forKeyedSubscript: "__nativeWsClose" as NSString)

        let emitFn: @convention(block) (Int, String, String) -> Void = { [weak self, weak resident] token, kind, text in
            guard let self, let resident, resident.activeToken == token else { return }
            let emit = resident.activeEmit
            switch kind {
            case "partial":
                if resident.finishGuard != nil {
                    self.armFinishGuard(for: resident, token: token, seconds: 15)
                }
                emit?(.partial(text))
            case "finishing":
                // The audio is handed over one chunk at a time, each waiting for the one before:
                // a service slower than the speech is still on it after the finger lifted.
                let behind = Int((ContinuousClock.now - resident.finishAsked) / .milliseconds(1))
                Self.logger.notice("custom service: \(text, privacy: .public) chunks left at release, taken in after \(behind) ms")
            case "final":
                resident.activeEmit = nil
                emit?(.final(text))
                let keepAlive = resident.context.evaluateScript("__orzenKeepAlive()")?.toBool() ?? true
                self.utteranceEnded(token: token, keepAlive: keepAlive)
            case "error":
                resident.activeEmit = nil
                emit?(.failure(text.isEmpty ? "识别失败" : text))
                let keepAlive = resident.context.evaluateScript("__orzenKeepAlive()")?.toBool() ?? true
                self.utteranceEnded(token: token, keepAlive: keepAlive)
            default:
                break
            }
        }
        ctx.setObject(emitFn, forKeyedSubscript: "__nativeEmit" as NSString)
    }

    private static func optionalString(_ value: JSValue?) -> String? {
        guard let value, !value.isUndefined, !value.isNull else { return nil }
        let s = value.toString() ?? ""
        return s.isEmpty ? nil : s
    }

    private static func optionalPositiveInt(_ value: JSValue?) -> Int? {
        guard let value, !value.isUndefined, !value.isNull, value.isNumber else { return nil }
        let n = value.toDouble()
        guard n.isFinite, n > 0, n <= 9_007_199_254_740_991 else { return nil }
        return Int(n)
    }

    private static func stringDict(_ value: JSValue?) -> [String: String] {
        guard let value, !value.isUndefined, !value.isNull, value.isObject, let dict = value.toDictionary() else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in dict { out[String(describing: k)] = String(describing: v) }
        return out
    }

    private static func stringArray(_ value: JSValue?) -> [String] {
        guard let value, !value.isUndefined, !value.isNull, value.isArray, let arr = value.toArray() else { return [] }
        return arr.map { String(describing: $0) }
    }
}
