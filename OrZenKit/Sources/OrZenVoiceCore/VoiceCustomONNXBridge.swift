import COrZenONNX
import Foundation
import JavaScriptCore

/// Tracks native ONNX Runtime sessions, tensors, KV caches, and acoustic feature extractors
/// owned by a single `VoiceCustomRuntime` resident context, releasing every native handle on dispose.
final class VoiceNativeONNXRegistry: @unchecked Sendable {
    private let sandbox: VoiceModelSandbox?
    private var nextID: Int = 1
    private var sessions: [Int: OpaquePointer] = [:]
    private var tensors: [Int: OpaquePointer] = [:]
    private var kvCaches: [Int: OpaquePointer] = [:]
    private var fbanks: [Int: VoiceHTKFbank] = [:]

    init(modelsDir: URL?, isCancelled: (@Sendable () -> Bool)? = nil) {
        if let modelsDir {
            self.sandbox = try? VoiceModelSandbox(rootURL: modelsDir, isCancelled: isCancelled)
        } else {
            self.sandbox = nil
        }
    }

    deinit {
        disposeAll()
    }

    func disposeAll() {
        for (_, ptr) in kvCaches { orzen_ort_kv_destroy(ptr) }
        kvCaches.removeAll()
        for (_, ptr) in tensors { orzen_ort_tensor_destroy(ptr) }
        tensors.removeAll()
        for (_, ptr) in sessions { orzen_ort_session_destroy(ptr) }
        sessions.removeAll()
        fbanks.removeAll()
    }

    private func allocID() -> Int {
        let id = nextID
        nextID += 1
        return id
    }

    // MARK: Bridge Installation (`jsQueue` only)

    func install(in ctx: JSContext) {
        installModelFileBridges(in: ctx)
        installAudioFeatureBridges(in: ctx)
        installONNXBridges(in: ctx)
    }

    private func installModelFileBridges(in ctx: JSContext) {
        let throwJS: (String) -> Void = { msg in
            guard let cur = JSContext.current() else { return }
            cur.exception = JSValue(newErrorFromMessage: msg, in: cur)
        }

        let listFn: @convention(block) (JSValue) -> Any = { [weak self] dirVal in
            guard let sandbox = self?.sandbox else { return [] }
            let dir = (dirVal.isUndefined || dirVal.isNull) ? "" : (dirVal.toString() ?? "")
            do { return try sandbox.list(relDir: dir) }
            catch { throwJS(Self.msg(error)); return [] }
        }
        let existsFn: @convention(block) (String) -> Bool = { [weak self] path in
            self?.sandbox?.exists(path) ?? false
        }
        let statFn: @convention(block) (String) -> Any = { [weak self] path in
            guard let s = self?.sandbox?.stat(path) else { return ["exists": false, "isDirectory": false, "size": 0] }
            return ["exists": s.exists, "isDirectory": s.isDirectory, "size": Double(s.size)]
        }
        let readBytesFn: @convention(block) (String, JSValue, JSValue) -> JSValue = { [weak self] path, offVal, lenVal in
            guard let cur = JSContext.current() else { return JSValue() }
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return JSValue(undefinedIn: cur) }
            let off: Int64? = (offVal.isUndefined || offVal.isNull || !offVal.isNumber) ? nil : Int64(offVal.toDouble())
            let len: Int? = (lenVal.isUndefined || lenVal.isNull || !lenVal.isNumber) ? nil : Int(lenVal.toDouble())
            do {
                let data = try sandbox.readBytes(path, offset: off, length: len)
                return VoiceJSBytes.makeUint8Array(data, in: cur)
            } catch {
                throwJS(Self.msg(error))
                return JSValue(undefinedIn: cur)
            }
        }
        let readTextFn: @convention(block) (String) -> String = { [weak self] path in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return "" }
            do { return try sandbox.readText(path) }
            catch { throwJS(Self.msg(error)); return "" }
        }
        let writeBytesFn: @convention(block) (String, JSValue) -> Void = { [weak self] path, dataVal in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return }
            let data = VoiceJSBytes.readData(from: dataVal) ?? Data()
            do { try sandbox.writeBytes(path, data: data) }
            catch { throwJS(Self.msg(error)) }
        }
        let appendBytesFn: @convention(block) (String, JSValue) -> Double = { [weak self] path, dataVal in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return -1 }
            let data = VoiceJSBytes.readData(from: dataVal) ?? Data()
            do { return Double(try sandbox.appendBytes(path, data: data)) }
            catch { throwJS(Self.msg(error)); return -1 }
        }
        let removeFn: @convention(block) (String) -> Void = { [weak self] path in
            guard let sandbox = self?.sandbox else { return }
            do { try sandbox.remove(path) }
            catch { throwJS(Self.msg(error)) }
        }
        let copySliceFn: @convention(block) (String, Double, Double, String, Bool) -> Double = { [weak self] src, off, len, dst, append in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return -1 }
            do { return Double(try sandbox.copySlice(srcRel: src, offset: Int64(off), length: Int64(len), dstRel: dst, append: append)) }
            catch { throwJS(Self.msg(error)); return -1 }
        }
        let transposeInt8Fn: @convention(block) (String, Double, Int, Int, String, Bool) -> Double = { [weak self] src, off, rows, cols, dst, append in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return -1 }
            do { return Double(try sandbox.transposeInt8(srcRel: src, offset: Int64(off), rows: rows, cols: cols, dstRel: dst, append: append)) }
            catch { throwJS(Self.msg(error)); return -1 }
        }
        let extractZipFn: @convention(block) (String, String, JSValue) -> Any = { [weak self] src, dst, filterVal in
            guard let sandbox = self?.sandbox else { throwJS("该服务未配置模型目录"); return [] }
            var filter: Set<String>?
            if !filterVal.isUndefined, !filterVal.isNull, filterVal.isArray, let arr = filterVal.toArray() {
                filter = Set(arr.map { String(describing: $0) })
            }
            do { return try sandbox.extractZip(srcRel: src, dstRelDir: dst, onlyEntries: filter) }
            catch { throwJS(Self.msg(error)); return [] }
        }

        ctx.setObject(listFn, forKeyedSubscript: "__nativeMFList" as NSString)
        ctx.setObject(existsFn, forKeyedSubscript: "__nativeMFExists" as NSString)
        ctx.setObject(statFn, forKeyedSubscript: "__nativeMFStat" as NSString)
        ctx.setObject(readBytesFn, forKeyedSubscript: "__nativeMFReadBytes" as NSString)
        ctx.setObject(readTextFn, forKeyedSubscript: "__nativeMFReadText" as NSString)
        ctx.setObject(writeBytesFn, forKeyedSubscript: "__nativeMFWriteBytes" as NSString)
        ctx.setObject(appendBytesFn, forKeyedSubscript: "__nativeMFAppendBytes" as NSString)
        ctx.setObject(removeFn, forKeyedSubscript: "__nativeMFRemove" as NSString)
        ctx.setObject(copySliceFn, forKeyedSubscript: "__nativeMFCopySlice" as NSString)
        ctx.setObject(transposeInt8Fn, forKeyedSubscript: "__nativeMFTransposeInt8" as NSString)
        ctx.setObject(extractZipFn, forKeyedSubscript: "__nativeMFExtractZip" as NSString)
    }

    private func installAudioFeatureBridges(in ctx: JSContext) {
        let createFbank: @convention(block) (JSValue) -> Int = { [weak self] opts in
            guard let self else { return 0 }
            let sr = Self.intProp(opts, "sampleRate") ?? 16_000
            let win = Self.intProp(opts, "winSamples") ?? 400
            let hop = Self.intProp(opts, "hopSamples") ?? 160
            let nfft = Self.intProp(opts, "nFft") ?? 512
            let mels = Self.intProp(opts, "numMelBins") ?? 39
            let energy = Self.boolProp(opts, "appendEnergy") ?? true
            let pre = Self.doubleProp(opts, "preemphasis") ?? 0.97
            let cms = Self.intProp(opts, "cmsWindow") ?? 50
            let id = self.allocID()
            self.fbanks[id] = VoiceHTKFbank(
                sampleRate: sr, winSamples: win, hopSamples: hop, nFft: nfft,
                numMelBins: mels, appendEnergy: energy, preemphasis: pre, cmsWindow: cms
            )
            return id
        }
        let pushFbank: @convention(block) (Int, JSValue) -> JSValue = { [weak self] id, pcmVal in
            guard let cur = JSContext.current(), let fb = self?.fbanks[id] else { return JSValue(nullIn: JSContext.current()) }
            let data = VoiceJSBytes.readData(from: pcmVal) ?? Data()
            let (frames, count) = fb.push(pcmBytes: data)
            let obj = JSValue(newObjectIn: cur)!
            obj.setObject(count, forKeyedSubscript: "numFrames" as NSString)
            obj.setObject(fb.featureDim, forKeyedSubscript: "dim" as NSString)
            obj.setObject(Self.makeFloat32Array(frames, in: cur), forKeyedSubscript: "frames" as NSString)
            return obj
        }
        let silenceFbank: @convention(block) (Int) -> JSValue = { [weak self] id in
            guard let cur = JSContext.current(), let fb = self?.fbanks[id] else { return JSValue(nullIn: JSContext.current()) }
            return Self.makeFloat32Array(fb.silenceFrame(), in: cur)
        }
        let resetFbank: @convention(block) (Int) -> Void = { [weak self] id in
            self?.fbanks[id]?.reset()
        }
        let freeFbank: @convention(block) (Int) -> Void = { [weak self] id in
            self?.fbanks.removeValue(forKey: id)
        }
        let whisperMel: @convention(block) (JSValue, JSValue) -> JSValue = { pcmVal, opts in
            guard let cur = JSContext.current() else { return JSValue() }
            let data = VoiceJSBytes.readData(from: pcmVal) ?? Data()
            let sr = Self.intProp(opts, "sampleRate") ?? 16_000
            let nfft = Self.intProp(opts, "nFft") ?? 400
            let hop = Self.intProp(opts, "hopSamples") ?? 160
            let mels = Self.intProp(opts, "numMelBins") ?? 128
            let norm = Self.boolProp(opts, "normalize") ?? true
            let (features, numFrames) = VoiceWhisperMel.extract(
                pcmBytes: data, sampleRate: sr, nFft: nfft, hopSamples: hop, numMelBins: mels, normalize: norm
            )
            let obj = JSValue(newObjectIn: cur)!
            obj.setObject(numFrames, forKeyedSubscript: "numFrames" as NSString)
            obj.setObject(mels, forKeyedSubscript: "dim" as NSString)
            obj.setObject(Self.makeFloat32Array(features, in: cur), forKeyedSubscript: "data" as NSString)
            return obj
        }

        ctx.setObject(createFbank, forKeyedSubscript: "__nativeFbankCreate" as NSString)
        ctx.setObject(pushFbank, forKeyedSubscript: "__nativeFbankPush" as NSString)
        ctx.setObject(silenceFbank, forKeyedSubscript: "__nativeFbankSilence" as NSString)
        ctx.setObject(resetFbank, forKeyedSubscript: "__nativeFbankReset" as NSString)
        ctx.setObject(freeFbank, forKeyedSubscript: "__nativeFbankFree" as NSString)
        ctx.setObject(whisperMel, forKeyedSubscript: "__nativeWhisperMel" as NSString)
    }

    private func installONNXBridges(in ctx: JSContext) {
        let throwJS: (String) -> Void = { msg in
            guard let cur = JSContext.current() else { return }
            cur.exception = JSValue(newErrorFromMessage: msg, in: cur)
        }

        let loadSession: @convention(block) (String, JSValue) -> JSValue = { [weak self] relPath, opts in
            guard let cur = JSContext.current() else { return JSValue() }
            guard let self, let sandbox = self.sandbox else {
                throwJS("该服务未配置模型目录")
                return JSValue(undefinedIn: cur)
            }
            do {
                let modelURL = try sandbox.resolve(relPath)
                let threads = Int32(Self.intProp(opts, "threads") ?? 4)
                let provider = Self.strProp(opts, "provider")?.lowercased() ?? "cpu"
                let useCoreML: Int32 = provider == "coreml" ? 1 : 0
                let optStr = Self.strProp(opts, "optLevel")?.lowercased() ?? "all"
                let optLevel: Int32 = optStr == "none" ? 0 : (optStr == "basic" ? 1 : 2)
                var errPtr: UnsafeMutablePointer<CChar>?
                guard let ptr = orzen_ort_session_create(modelURL.path, threads, useCoreML, optLevel, &errPtr) else {
                    throwJS(Self.takeCString(errPtr) ?? "加载模型失败")
                    return JSValue(undefinedIn: cur)
                }
                let id = self.allocID()
                self.sessions[id] = ptr

                let info = JSValue(newObjectIn: cur)!
                info.setObject(id, forKeyedSubscript: "id" as NSString)
                info.setObject(Self.sessionIOInfo(ptr, isInput: true, in: cur), forKeyedSubscript: "inputs" as NSString)
                info.setObject(Self.sessionIOInfo(ptr, isInput: false, in: cur), forKeyedSubscript: "outputs" as NSString)
                return info
            } catch {
                throwJS(Self.msg(error))
                return JSValue(undefinedIn: cur)
            }
        }

        let disposeSession: @convention(block) (Int) -> Void = { [weak self] id in
            if let ptr = self?.sessions.removeValue(forKey: id) {
                orzen_ort_session_destroy(ptr)
            }
        }

        let createTensor: @convention(block) (String, JSValue, JSValue) -> Int = { [weak self] typeStr, dimsVal, dataVal in
            guard let self else { return 0 }
            let dtype = Self.parseDType(typeStr)
            let dims = Self.int64Array(dimsVal)
            let bytes = VoiceJSBytes.readData(from: dataVal) ?? Data()
            var errPtr: UnsafeMutablePointer<CChar>?
            let ptr: OpaquePointer? = dims.withUnsafeBufferPointer { dimBuf in
                bytes.withUnsafeBytes { raw in
                    orzen_ort_tensor_create(dtype, dimBuf.baseAddress, Int32(dims.count), raw.baseAddress, bytes.count, &errPtr)
                }
            }
            guard let ptr else {
                throwJS(Self.takeCString(errPtr) ?? "创建张量失败")
                return 0
            }
            let id = self.allocID()
            self.tensors[id] = ptr
            return id
        }

        let tensorInfo: @convention(block) (Int) -> JSValue = { [weak self] id in
            guard let cur = JSContext.current(), let ptr = self?.tensors[id] else { return JSValue(nullIn: JSContext.current()) }
            let ndims = Int(orzen_ort_tensor_ndims(ptr))
            var dims = [Int64](repeating: 0, count: max(1, ndims))
            _ = dims.withUnsafeMutableBufferPointer { orzen_ort_tensor_dims(ptr, $0.baseAddress, Int32(ndims)) }
            let obj = JSValue(newObjectIn: cur)!
            obj.setObject(Self.dtypeName(orzen_ort_tensor_type(ptr)), forKeyedSubscript: "type" as NSString)
            obj.setObject(dims.prefix(ndims).map { Double($0) }, forKeyedSubscript: "dims" as NSString)
            obj.setObject(Int(orzen_ort_tensor_byte_len(ptr)), forKeyedSubscript: "byteLength" as NSString)
            return obj
        }

        let tensorRead: @convention(block) (Int) -> JSValue = { [weak self] id in
            guard let cur = JSContext.current(), let ptr = self?.tensors[id] else { return JSValue(nullIn: JSContext.current()) }
            let byteLen = orzen_ort_tensor_byte_len(ptr)
            let data: Data
            if byteLen > 0, let raw = orzen_ort_tensor_data(ptr) {
                data = Data(bytes: raw, count: byteLen)
            } else {
                data = Data()
            }
            return VoiceJSBytes.makeUint8Array(data, in: cur)
        }

        let tensorArgmax: @convention(block) (Int, Double) -> Double = { [weak self] id, rowIndex in
            guard let ptr = self?.tensors[id] else { throwJS("无效的张量句柄"); return -1 }
            var outIdx: Int64 = 0
            var errPtr: UnsafeMutablePointer<CChar>?
            let rc = orzen_ort_tensor_argmax(ptr, Int64(rowIndex), &outIdx, &errPtr)
            if rc != 0 {
                throwJS(Self.takeCString(errPtr) ?? "argmax 失败")
                return -1
            }
            return Double(outIdx)
        }

        let disposeTensor: @convention(block) (Int) -> Void = { [weak self] id in
            if let ptr = self?.tensors.removeValue(forKey: id) {
                orzen_ort_tensor_destroy(ptr)
            }
        }

        let createKV: @convention(block) (Int, Int, Int, Int, String) -> Int = { [weak self] layers, maxLen, kvHeads, headDim, typeStr in
            guard let self else { return 0 }
            var errPtr: UnsafeMutablePointer<CChar>?
            guard let ptr = orzen_ort_kv_create(Int32(layers), Int64(maxLen), Int64(kvHeads), Int64(headDim), Self.parseDType(typeStr), &errPtr) else {
                throwJS(Self.takeCString(errPtr) ?? "创建 KV 缓存失败")
                return 0
            }
            let id = self.allocID()
            self.kvCaches[id] = ptr
            return id
        }

        let resetKV: @convention(block) (Int) -> Void = { [weak self] id in
            if let ptr = self?.kvCaches[id] { orzen_ort_kv_reset(ptr) }
        }

        let disposeKV: @convention(block) (Int) -> Void = { [weak self] id in
            if let ptr = self?.kvCaches.removeValue(forKey: id) { orzen_ort_kv_destroy(ptr) }
        }

        let runSession: @convention(block) (Int, JSValue, JSValue, JSValue) -> JSValue = { [weak self] sessID, feedsVal, outNamesVal, kvOptsVal in
            guard let cur = JSContext.current() else { return JSValue() }
            guard let self, let sessPtr = self.sessions[sessID] else {
                throwJS("无效的模型会话")
                return JSValue(undefinedIn: cur)
            }
            guard let feedArr = feedsVal.toArray() else {
                throwJS("输入张量列表格式无效")
                return JSValue(undefinedIn: cur)
            }
            var inNames: [String] = []
            var inPtrs: [OpaquePointer?] = []
            for item in feedArr {
                guard let dict = item as? [String: Any],
                      let name = dict["name"] as? String,
                      let tid = (dict["tensorId"] as? NSNumber)?.intValue,
                      let tPtr = self.tensors[tid] else {
                    throwJS("输入张量项无效")
                    return JSValue(undefinedIn: cur)
                }
                inNames.append(name)
                inPtrs.append(tPtr)
            }

            var kvPtr: OpaquePointer?
            var kvInNames: [String] = []
            var kvOutNames: [String] = []
            var kvStartPos: Int64 = 0
            if !kvOptsVal.isUndefined, !kvOptsVal.isNull, kvOptsVal.isObject {
                if let kvID = Self.intProp(kvOptsVal, "kvId"), let p = self.kvCaches[kvID] {
                    kvPtr = p
                    kvStartPos = Int64(Self.doubleProp(kvOptsVal, "position") ?? 0)
                    if let arr = kvOptsVal.forProperty("inputNames")?.toArray() {
                        kvInNames = arr.map { String(describing: $0) }
                    }
                    if let arr = kvOptsVal.forProperty("outputNames")?.toArray() {
                        kvOutNames = arr.map { String(describing: $0) }
                    }
                }
            }

            let outNames: [String]
            if !outNamesVal.isUndefined, !outNamesVal.isNull, outNamesVal.isArray, let arr = outNamesVal.toArray() {
                outNames = arr.map { String(describing: $0) }
            } else {
                let kvOutSet = Set(kvOutNames)
                let n = Int(orzen_ort_session_output_count(sessPtr))
                outNames = (0..<n)
                    .map { String(cString: orzen_ort_session_output_name(sessPtr, Int32($0))) }
                    .filter { !kvOutSet.contains($0) }
            }

            var outPtrs = [OpaquePointer?](repeating: nil, count: outNames.count)
            var errPtr: UnsafeMutablePointer<CChar>?
            let rc: Int32 = Self.withCStringArray(inNames) { cInNames in
                Self.withCStringArray(outNames) { cOutNames in
                    Self.withCStringArray(kvInNames) { cKvIn in
                        Self.withCStringArray(kvOutNames) { cKvOut in
                            inPtrs.withUnsafeBufferPointer { inBuf in
                                outPtrs.withUnsafeMutableBufferPointer { outBuf in
                                    orzen_ort_session_run(
                                        sessPtr,
                                        cInNames, inBuf.baseAddress, Int32(inNames.count),
                                        kvPtr, cKvIn, cKvOut, Int32(min(kvInNames.count, kvOutNames.count)), kvStartPos,
                                        cOutNames, Int32(outNames.count), outBuf.baseAddress,
                                        &errPtr
                                    )
                                }
                            }
                        }
                    }
                }
            }
            if rc != 0 {
                throwJS(Self.takeCString(errPtr) ?? "推理执行失败")
                return JSValue(undefinedIn: cur)
            }

            let res = JSValue(newObjectIn: cur)!
            for (i, name) in outNames.enumerated() {
                if let ptr = outPtrs[i] {
                    let tid = self.allocID()
                    self.tensors[tid] = ptr
                    res.setObject(tid, forKeyedSubscript: name as NSString)
                }
            }
            return res
        }

        ctx.setObject(loadSession, forKeyedSubscript: "__nativeOnnxLoad" as NSString)
        ctx.setObject(disposeSession, forKeyedSubscript: "__nativeOnnxDisposeSession" as NSString)
        ctx.setObject(createTensor, forKeyedSubscript: "__nativeOnnxCreateTensor" as NSString)
        ctx.setObject(tensorInfo, forKeyedSubscript: "__nativeOnnxTensorInfo" as NSString)
        ctx.setObject(tensorRead, forKeyedSubscript: "__nativeOnnxTensorRead" as NSString)
        ctx.setObject(tensorArgmax, forKeyedSubscript: "__nativeOnnxTensorArgmax" as NSString)
        ctx.setObject(disposeTensor, forKeyedSubscript: "__nativeOnnxDisposeTensor" as NSString)
        ctx.setObject(createKV, forKeyedSubscript: "__nativeOnnxCreateKV" as NSString)
        ctx.setObject(resetKV, forKeyedSubscript: "__nativeOnnxResetKV" as NSString)
        ctx.setObject(disposeKV, forKeyedSubscript: "__nativeOnnxDisposeKV" as NSString)
        ctx.setObject(runSession, forKeyedSubscript: "__nativeOnnxRun" as NSString)
    }

    // MARK: Conversion Helpers

    private static func makeFloat32Array(_ values: [Float], in ctx: JSContext) -> JSValue {
        let ctxRef = ctx.jsGlobalContextRef!
        var exception: JSValueRef?
        guard let obj = JSObjectMakeTypedArray(ctxRef, kJSTypedArrayTypeFloat32Array, values.count, &exception),
              exception == nil else {
            return JSValue(undefinedIn: ctx)
        }
        if !values.isEmpty, let dest = JSObjectGetTypedArrayBytesPtr(ctxRef, obj, &exception), exception == nil {
            values.withUnsafeBytes { raw in
                dest.copyMemory(from: raw.baseAddress!, byteCount: raw.count)
            }
        }
        return JSValue(jsValueRef: obj, in: ctx)
    }

    private static func sessionIOInfo(_ ptr: OpaquePointer, isInput: Bool, in ctx: JSContext) -> JSValue {
        let arr = JSValue(newArrayIn: ctx)!
        let count = Int(isInput ? orzen_ort_session_input_count(ptr) : orzen_ort_session_output_count(ptr))
        for i in 0..<count {
            let name = String(cString: isInput ? orzen_ort_session_input_name(ptr, Int32(i)) : orzen_ort_session_output_name(ptr, Int32(i)))
            let ty = isInput ? orzen_ort_session_input_type(ptr, Int32(i)) : orzen_ort_session_output_type(ptr, Int32(i))
            let ndims = Int(isInput ? orzen_ort_session_input_dims(ptr, Int32(i), nil, 0) : orzen_ort_session_output_dims(ptr, Int32(i), nil, 0))
            var dims = [Int64](repeating: 0, count: max(1, ndims))
            _ = dims.withUnsafeMutableBufferPointer { buf in
                isInput ? orzen_ort_session_input_dims(ptr, Int32(i), buf.baseAddress, Int32(ndims))
                        : orzen_ort_session_output_dims(ptr, Int32(i), buf.baseAddress, Int32(ndims))
            }
            let item = JSValue(newObjectIn: ctx)!
            item.setObject(name, forKeyedSubscript: "name" as NSString)
            item.setObject(dtypeName(ty), forKeyedSubscript: "type" as NSString)
            item.setObject(dims.prefix(ndims).map { Double($0) }, forKeyedSubscript: "dims" as NSString)
            arr.setObject(item, atIndexedSubscript: i)
        }
        return arr
    }

    private static func parseDType(_ str: String) -> Int32 {
        switch str.lowercased() {
        case "float32", "float", "f32": return Int32(ORZEN_ORT_FLOAT.rawValue)
        case "float16", "fp16", "f16": return Int32(ORZEN_ORT_FLOAT16.rawValue)
        case "int64", "i64": return Int32(ORZEN_ORT_INT64.rawValue)
        case "int32", "i32": return Int32(ORZEN_ORT_INT32.rawValue)
        case "int8", "i8": return Int32(ORZEN_ORT_INT8.rawValue)
        case "uint8", "u8": return Int32(ORZEN_ORT_UINT8.rawValue)
        case "bool": return Int32(ORZEN_ORT_BOOL.rawValue)
        default: return 0
        }
    }

    private static func dtypeName(_ dt: Int32) -> String {
        switch dt {
        case Int32(ORZEN_ORT_FLOAT.rawValue): return "float32"
        case Int32(ORZEN_ORT_FLOAT16.rawValue): return "float16"
        case Int32(ORZEN_ORT_INT64.rawValue): return "int64"
        case Int32(ORZEN_ORT_INT32.rawValue): return "int32"
        case Int32(ORZEN_ORT_INT8.rawValue): return "int8"
        case Int32(ORZEN_ORT_UINT8.rawValue): return "uint8"
        case Int32(ORZEN_ORT_BOOL.rawValue): return "bool"
        default: return "unknown"
        }
    }

    private static func withCStringArray<R>(_ strings: [String], body: (UnsafePointer<UnsafePointer<CChar>?>?) -> R) -> R {
        var cStrings: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) }
        defer { for p in cStrings { free(p) } }
        let constPtrs: [UnsafePointer<CChar>?] = cStrings.map { $0.map { UnsafePointer($0) } }
        return constPtrs.withUnsafeBufferPointer { body($0.baseAddress) }
    }

    private static func int64Array(_ val: JSValue?) -> [Int64] {
        guard let val, val.isArray, let arr = val.toArray() else { return [] }
        return arr.map { ($0 as? NSNumber)?.int64Value ?? 0 }
    }

    private static func intProp(_ obj: JSValue?, _ key: String) -> Int? {
        guard let obj, obj.isObject, let v = obj.forProperty(key), !v.isUndefined, !v.isNull, v.isNumber else { return nil }
        return Int(v.toInt32())
    }

    private static func doubleProp(_ obj: JSValue?, _ key: String) -> Double? {
        guard let obj, obj.isObject, let v = obj.forProperty(key), !v.isUndefined, !v.isNull, v.isNumber else { return nil }
        return v.toDouble()
    }

    private static func boolProp(_ obj: JSValue?, _ key: String) -> Bool? {
        guard let obj, obj.isObject, let v = obj.forProperty(key), !v.isUndefined, !v.isNull else { return nil }
        return v.toBool()
    }

    private static func strProp(_ obj: JSValue?, _ key: String) -> String? {
        guard let obj, obj.isObject, let v = obj.forProperty(key), !v.isUndefined, !v.isNull else { return nil }
        let s = v.toString() ?? ""
        return s.isEmpty ? nil : s
    }

    private static func takeCString(_ ptr: UnsafeMutablePointer<CChar>?) -> String? {
        guard let ptr else { return nil }
        defer { orzen_ort_free_string(ptr) }
        return String(cString: ptr)
    }

    private static func msg(_ error: Error) -> String {
        (error as? VoiceServiceError)?.message ?? error.localizedDescription
    }
}
