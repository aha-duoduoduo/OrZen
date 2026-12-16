import Foundation
import JavaScriptCore

extension VoiceCustomRuntime {
    /// Runs a custom service's optional offline `prepare(ctx)` hook once after model assets finish downloading.
    /// Completely omits native network bridges so `prepare(ctx)` cannot reach the network even via globals,
    /// and honors Swift task cancellation plus a safety timeout.
    public func runPrepare(
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL,
        timeoutSeconds: TimeInterval = 120
    ) async throws {
        try Task.checkCancellation()
        final class PrepareGate: @unchecked Sendable {
            private let lock = NSLock()
            private var cancelled = false
            private var settled = false
            private var timeoutWork: DispatchWorkItem?
            private var resident: Resident?
            private var continuation: CheckedContinuation<Void, Error>?

            var isCancelled: Bool { lock.withLock { cancelled } }

            func bind(continuation: CheckedContinuation<Void, Error>) -> Bool {
                lock.withLock {
                    if cancelled || settled {
                        settled = true
                        return false
                    }
                    self.continuation = continuation
                    return true
                }
            }

            func attach(resident: Resident, timeoutWork: DispatchWorkItem) -> Bool {
                lock.withLock {
                    if cancelled || settled { return false }
                    self.resident = resident
                    self.timeoutWork = timeoutWork
                    return true
                }
            }

            func markCancelled() {
                lock.withLock { cancelled = true }
            }

            /// Must be called on `queue` so JSContext/ONNX handles are disposed on their owning queue.
            func settleOnQueue(_ result: Result<Void, Error>) {
                let (res, tw, cont): (Resident?, DispatchWorkItem?, CheckedContinuation<Void, Error>?) = lock.withLock {
                    if settled { return (nil, nil, nil) }
                    settled = true
                    let r = resident; resident = nil
                    let t = timeoutWork; timeoutWork = nil
                    let c = continuation; continuation = nil
                    return (r, t, c)
                }
                tw?.cancel()
                if let res {
                    _ = res.context.evaluateScript("if (typeof __orzenAbortPrepare === 'function') __orzenAbortPrepare();")
                    res.dispose()
                }
                if let cont {
                    switch result {
                    case .success: cont.resume()
                    case .failure(let err): cont.resume(throwing: err)
                    }
                }
            }
        }

        let gate = PrepareGate()
        let queue = DispatchQueue(label: "orzen.voice.prepare", qos: .userInitiated)

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                guard gate.bind(continuation: cont) else {
                    cont.resume(throwing: CancellationError())
                    return
                }
                queue.async {
                    if gate.isCancelled {
                        gate.settleOnQueue(.failure(CancellationError()))
                        return
                    }
                    guard let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else {
                        gate.settleOnQueue(.failure(VoiceServiceError("无法启动脚本引擎")))
                        return
                    }
                    let network = VoiceNativeNetwork(jsQueue: queue)
                    let onnx = VoiceNativeONNXRegistry(modelsDir: modelsDir, isCancelled: { gate.isCancelled })
                    let timers = TimerRegistry()
                    let temp = Resident(
                        source: source, config: config, modelsDir: modelsDir,
                        vm: vm, context: ctx, network: network, onnx: onnx, timers: timers, storage: storage
                    )
                    let timeoutWork = DispatchWorkItem {
                        gate.markCancelled()
                        gate.settleOnQueue(.failure(VoiceServiceError("模型准备超时")))
                    }
                    guard gate.attach(resident: temp, timeoutWork: timeoutWork) else {
                        temp.dispose()
                        gate.settleOnQueue(.failure(CancellationError()))
                        return
                    }
                    queue.asyncAfter(deadline: .now() + max(1, timeoutSeconds), execute: timeoutWork)

                    ctx.exceptionHandler = { _, exception in
                        if gate.isCancelled {
                            gate.settleOnQueue(.failure(CancellationError()))
                        } else {
                            gate.settleOnQueue(.failure(VoiceServiceError(exception?.toString() ?? "模型准备失败")))
                        }
                    }
                    self.installBridges(in: ctx, resident: temp, config: config, queue: queue, allowNetwork: false)
                    ctx.evaluateScript(VoiceCustomShim.runtime)
                    ctx.evaluateScript(source)
                    if gate.isCancelled {
                        gate.settleOnQueue(.failure(CancellationError()))
                        return
                    }
                    let doneBlock: @convention(block) () -> Void = {
                        gate.settleOnQueue(gate.isCancelled ? .failure(CancellationError()) : .success(()))
                    }
                    let failBlock: @convention(block) (String) -> Void = { msg in
                        if gate.isCancelled {
                            gate.settleOnQueue(.failure(CancellationError()))
                        } else {
                            gate.settleOnQueue(.failure(VoiceServiceError(msg.isEmpty ? "模型准备失败" : msg)))
                        }
                    }
                    if let fn = ctx.objectForKeyedSubscript("__orzenRunPrepare"), !fn.isUndefined {
                        fn.call(withArguments: [
                            JSValue(object: doneBlock, in: ctx)!,
                            JSValue(object: failBlock, in: ctx)!
                        ])
                    } else {
                        gate.settleOnQueue(.success(()))
                    }
                }
            }
        } onCancel: {
            gate.markCancelled()
            queue.async {
                gate.settleOnQueue(.failure(CancellationError()))
            }
        }
    }
}

/// One live voice utterance running against a user-imported custom recognition service.
public final class VoiceCustomSession: VoiceRecognition, @unchecked Sendable {
    private let runtime: VoiceCustomRuntime
    private let manifest: VoiceCustomManifest
    private let framer: VoiceAudioFramer
    private let onEvent: VoiceEvent.Handler

    private let lock = NSLock()
    private var token: Int = 0
    private var ready = false
    private var finished = false
    private var cancelled = false
    private var settled = false
    private var toldFull = false
    private var pendingChunks: [VoiceEncodedChunk] = []
    private var pendingFinishWAV: Data??
    private let maxPendingChunks = 300

    init(
        runtime: VoiceCustomRuntime,
        manifest: VoiceCustomManifest,
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL?,
        framer: VoiceAudioFramer,
        onEvent: @escaping VoiceEvent.Handler
    ) {
        self.runtime = runtime
        self.manifest = manifest
        self.framer = framer
        self.onEvent = onEvent

        // Strongly capture self in emit/completion so callers dropping the session right after
        // finish() still receive final text or errors; resident clears activeEmit on settlement
        // or teardown so no retain cycle persists.
        runtime.beginUtterance(source: source, config: config, storage: storage, modelsDir: modelsDir, emit: { event in
            self.deliver(event)
        }) { assignedToken, error in
            if let error {
                self.deliver(.failure((error as? VoiceServiceError)?.message ?? error.localizedDescription))
                return
            }
            let queued: ([VoiceEncodedChunk], Data??, Bool) = self.lock.withLock {
                if self.cancelled { return ([], nil, true) }
                self.token = assignedToken
                self.ready = true
                let chunks = self.pendingChunks
                self.pendingChunks.removeAll(keepingCapacity: false)
                let fin = self.pendingFinishWAV
                self.pendingFinishWAV = nil
                return (chunks, fin, false)
            }
            if queued.2 {
                runtime.cancelUtterance(token: assignedToken, keepAlive: manifest.keepAlive)
                return
            }
            for chunk in queued.0 { runtime.sendAudioChunk(token: assignedToken, chunk: chunk) }
            if let wavOpt = queued.1 { runtime.finishUtterance(token: assignedToken, wav: wavOpt) }
        }
    }

    public func push(_ samples: UnsafePointer<Float>, count: Int) {
        let chunks: [VoiceEncodedChunk]
        let full: Bool
        do {
            (chunks, full) = try lock.withLock {
                guard !finished, !cancelled else { return ([], false) }
                let out = try framer.push(samples, count: count)
                guard framer.isFull, !toldFull else { return (out, false) }
                toldFull = true
                return (out, true)
            }
        } catch {
            deliver(.failure((error as? VoiceServiceError)?.message ?? error.localizedDescription))
            return
        }
        if full { deliver(.full) }
        guard !chunks.isEmpty else { return }
        let sendToken: Int? = lock.withLock {
            guard !cancelled else { return nil }
            if ready { return token }
            for c in chunks {
                if pendingChunks.count >= maxPendingChunks { pendingChunks.removeFirst() }
                pendingChunks.append(c)
            }
            return nil
        }
        if let sendToken {
            for chunk in chunks { runtime.sendAudioChunk(token: sendToken, chunk: chunk) }
        }
    }

    public func finish() {
        let flushed: (tail: VoiceEncodedChunk?, wav: Data?)
        let sendToken: Int?
        do {
            (flushed, sendToken) = try lock.withLock {
                guard !finished, !cancelled else { return ((nil, nil), nil) }
                finished = true
                let out = try framer.flush()
                if ready { return (out, token) }
                if let tail = out.tail { pendingChunks.append(tail) }
                pendingFinishWAV = .some(out.wav)
                return (out, nil)
            }
        } catch {
            deliver(.failure((error as? VoiceServiceError)?.message ?? error.localizedDescription))
            return
        }
        if let sendToken {
            if let tail = flushed.tail { runtime.sendAudioChunk(token: sendToken, chunk: tail) }
            runtime.finishUtterance(token: sendToken, wav: flushed.wav)
        }
    }

    public func cancel() {
        let cancelToken: Int? = lock.withLock {
            guard !cancelled, !settled else { return nil }
            cancelled = true
            finished = true
            pendingChunks.removeAll(keepingCapacity: false)
            pendingFinishWAV = nil
            return ready ? token : nil
        }
        if let cancelToken {
            runtime.cancelUtterance(token: cancelToken, keepAlive: manifest.keepAlive)
        }
    }

    private func deliver(_ event: VoiceEvent) {
        let shouldSend: Bool = lock.withLock {
            guard !cancelled, !settled else { return false }
            switch event {
            case .partial, .status, .full:
                return true
            case .final, .failure:
                settled = true
                return true
            }
        }
        guard shouldSend else { return }
        let handler = onEvent
        DispatchQueue.main.async { MainActor.assumeIsolated { handler(event) } }
    }
}
