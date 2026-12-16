import CryptoKit
import Foundation
import JavaScriptCore

/// Validates a custom recognition service script inside a disposable, network-free `JSContext`
/// and extracts its declared manifest (`name`, `fields`, `audio`, `keepAlive`).
enum VoiceCustomManifestParser {
    static func inspect(source: String) throws -> VoiceCustomManifest {
        guard !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw VoiceServiceError("导入的内容为空")
        }
        guard let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else {
            throw VoiceServiceError("无法启动脚本引擎")
        }
        var scriptError: String?
        ctx.exceptionHandler = { _, exception in
            scriptError = exception?.toString() ?? "脚本解析失败"
        }
        ctx.evaluateScript(inspectShim)
        ctx.evaluateScript(source)
        if let scriptError {
            throw VoiceServiceError(scriptError)
        }
        guard let def = ctx.evaluateScript("__orzenResolveDefinition()"),
              !def.isUndefined, !def.isNull, def.isObject else {
            throw VoiceServiceError("没有找到识别服务定义（请使用 defineVoiceService 或 module.exports）")
        }
        guard ctx.evaluateScript("typeof __orzenResolveDefinition().start")?.toString() == "function" else {
            throw VoiceServiceError("识别服务缺少 start 方法")
        }

        let rawName = optionalString(def.forProperty("name"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = rawName.isEmpty ? "自定义服务" : rawName
        let fields = parseFields(def.forProperty("fields"))
        let audio = parseAudio(def.forProperty("audio"))
        let models = try parseModels(def.forProperty("models"))
        let hasPrepare = def.forProperty("prepare")?.isObject == true
        // What `prepare` produces from the downloads: the version the script declares for it, or,
        // without one, the whole script, since `prepare` may call any helper in it.
        let prepareVersion: String? = {
            guard let v = def.forProperty("prepareVersion"), !v.isUndefined, !v.isNull else { return nil }
            if v.isString {
                let s = (v.toString() ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                return s.isEmpty ? nil : s
            }
            if v.isNumber {
                let d = v.toDouble()
                guard d.isFinite else { return nil }
                return v.toString()
            }
            return nil
        }()
        let prepareDigest: String? = hasPrepare
            ? SHA256.hash(data: Data((prepareVersion.map { "version:" + $0 } ?? source).utf8))
                .map { String(format: "%02x", $0) }.joined()
            : nil
        let keepAliveVal = def.forProperty("keepAlive")
        let keepAlive = (keepAliveVal == nil || keepAliveVal!.isUndefined) ? true : keepAliveVal!.toBool()

        return VoiceCustomManifest(
            name: name,
            fields: fields,
            audio: audio,
            keepAlive: keepAlive,
            models: models,
            hasPrepare: hasPrepare,
            prepareDigest: prepareDigest
        )
    }

    private static func parseFields(_ value: JSValue?) -> [VoiceFieldSpec] {
        guard let value, value.isArray else { return [] }
        let count = Int(value.forProperty("length")?.toInt32() ?? 0)
        var fields: [VoiceFieldSpec] = []
        var seen: Set<String> = []
        for idx in 0..<count {
            guard let item = value.atIndex(idx), item.isObject else { continue }
            let key = optionalString(item.forProperty("key"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !key.isEmpty, !seen.contains(key) else { continue }
            seen.insert(key)
            let rawLabel = optionalString(item.forProperty("label"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let label = rawLabel.isEmpty ? key : rawLabel
            let rawType = optionalString(item.forProperty("type"))?.lowercased() ?? "text"
            let type = VoiceFieldType(rawValue: rawType) ?? .text
            let required = item.forProperty("required")?.toBool() ?? false
            let placeholder = optionalString(item.forProperty("placeholder"))
            let defaultValue = optionalString(item.forProperty("default")) ?? optionalString(item.forProperty("defaultValue"))
            var choices: [VoiceFieldChoice] = []
            if let rawChoices = item.forProperty("choices"), rawChoices.isArray {
                let cLen = Int(rawChoices.forProperty("length")?.toInt32() ?? 0)
                for cIdx in 0..<cLen {
                    guard let cItem = rawChoices.atIndex(cIdx) else { continue }
                    if cItem.isString, let s = cItem.toString() {
                        choices.append(VoiceFieldChoice(value: s, label: s))
                    } else if cItem.isObject, let cv = optionalString(cItem.forProperty("value")) {
                        let cl = optionalString(cItem.forProperty("label")) ?? cv
                        choices.append(VoiceFieldChoice(value: cv, label: cl))
                    }
                }
            }
            fields.append(VoiceFieldSpec(
                key: key, label: label, type: type, required: required,
                placeholder: placeholder, defaultValue: defaultValue, choices: choices
            ))
        }
        return fields
    }

    private static func parseAudio(_ value: JSValue?) -> VoiceAudioSpec {
        guard let value, value.isObject else { return VoiceAudioSpec() }
        let fmtStr = optionalString(value.forProperty("format"))?.lowercased() ?? "pcm"
        let format = VoiceAudioFormat(rawValue: fmtStr) ?? .pcm
        let sampleRate = optionalInt(value.forProperty("sampleRate")) ?? 16_000
        let frameMs = optionalInt(value.forProperty("frameMs")) ?? 20
        let chunkFrames = optionalInt(value.forProperty("chunkFrames")) ?? 5
        let leadSilenceMs = optionalInt(value.forProperty("leadSilenceMs")) ?? 0
        let bitrate = optionalInt(value.forProperty("bitrate")) ?? 32_000
        return VoiceAudioSpec(
            format: format,
            sampleRate: sampleRate,
            frameMs: frameMs,
            chunkFrames: chunkFrames,
            leadSilenceMs: leadSilenceMs,
            bitrate: bitrate
        )
    }

    private static func parseModels(_ value: JSValue?) throws -> [VoiceModelAssetSpec] {
        guard let value, !value.isUndefined, !value.isNull else { return [] }
        guard value.isArray else {
            throw VoiceServiceError("模型列表格式无效")
        }
        let count = Int(value.forProperty("length")?.toInt32() ?? 0)
        var models: [VoiceModelAssetSpec] = []
        var seen: Set<String> = []
        let idAllowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-")
        for idx in 0..<count {
            guard let item = value.atIndex(idx), item.isObject else { continue }
            let destination = (optionalString(item.forProperty("path")) ?? optionalString(item.forProperty("destination")))?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let destination, !isSafeRelativePath(destination) {
                throw VoiceServiceError("模型目标路径无效：\(destination)")
            }
            let explicitID = optionalString(item.forProperty("id"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let rawID: String
            if !explicitID.isEmpty {
                rawID = explicitID
            } else if let destination, !destination.isEmpty {
                rawID = String(destination.unicodeScalars.map { idAllowed.contains($0) ? Character($0) : "_" }).prefix(64).description
            } else {
                rawID = ""
            }
            guard !rawID.isEmpty, rawID.count <= 64,
                  !rawID.hasPrefix("."), !rawID.contains(".."),
                  rawID.unicodeScalars.allSatisfy({ idAllowed.contains($0) }),
                  !seen.contains(rawID) else {
                throw VoiceServiceError("模型标识无效或重复：\(rawID)")
            }
            seen.insert(rawID)
            guard let urlStr = optionalString(item.forProperty("url"))?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let url = URL(string: urlStr),
                  let scheme = url.scheme?.lowercased(),
                  let host = url.host?.lowercased(), !host.isEmpty else {
                throw VoiceServiceError("模型“\(rawID)”缺少有效的下载地址")
            }
            let isLocalHTTP = scheme == "http" && (host == "127.0.0.1" || host == "localhost")
            guard scheme == "https" || isLocalHTTP else {
                throw VoiceServiceError("模型“\(rawID)”的下载地址必须使用 HTTPS")
            }
            let name = optionalString(item.forProperty("name"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? rawID
            let sha256 = try optionalHexHash(item.forProperty("sha256"), expectedLength: 64, label: "SHA-256", assetName: rawID)
            let md5 = try optionalHexHash(item.forProperty("md5"), expectedLength: 32, label: "MD5", assetName: rawID)
            let size = optionalInt64(item.forProperty("size"))
            let rawExtract = optionalString(item.forProperty("extract"))?.lowercased() ?? "none"
            guard let extract = VoiceModelExtractFormat(rawValue: rawExtract) else {
                throw VoiceServiceError("模型“\(rawID)”不支持解压格式：\(rawExtract)")
            }
            models.append(VoiceModelAssetSpec(
                id: rawID,
                name: name.isEmpty ? rawID : name,
                url: urlStr,
                sha256: sha256,
                md5: md5,
                size: size,
                extract: extract,
                destination: destination
            ))
        }
        return models
    }

    private static func optionalHexHash(_ value: JSValue?, expectedLength: Int, label: String, assetName: String) throws -> String? {
        guard let raw = optionalString(value)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty else {
            return nil
        }
        guard raw.count == expectedLength,
              raw.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }) else {
            throw VoiceServiceError("模型“\(assetName)”的 \(label) 校验值格式无效")
        }
        return raw
    }

    private static func optionalInt64(_ value: JSValue?) -> Int64? {
        guard let value, !value.isUndefined, !value.isNull, value.isNumber else { return nil }
        let d = value.toDouble()
        guard d.isFinite, d > 0 else { return nil }
        return Int64(d)
    }

    private static func isSafeRelativePath(_ path: String) -> Bool {
        if path.isEmpty || path.hasPrefix("/") || path.hasPrefix("\\") || path.contains("\0") { return false }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        for p in parts where p == ".." || p == "." || p.isEmpty {
            return false
        }
        return true
    }

    private static func optionalString(_ value: JSValue?) -> String? {
        guard let value, !value.isUndefined, !value.isNull else { return nil }
        let s = value.toString() ?? ""
        return s.isEmpty ? nil : s
    }

    private static func optionalInt(_ value: JSValue?) -> Int? {
        guard let value, !value.isUndefined, !value.isNull, value.isNumber else { return nil }
        let n = Int(value.toInt32())
        return n > 0 ? n : nil
    }

    private static let inspectShim = """
    var module = { exports: null };
    var exports = {};
    var __orzenDefined = null;
    function defineVoiceService(def) { __orzenDefined = def; return def; }
    function __orzenResolveDefinition() {
      if (__orzenDefined && typeof __orzenDefined === 'object') return __orzenDefined;
      if (module.exports && typeof module.exports === 'object') return module.exports;
      if (exports && typeof exports.start === 'function') return exports;
      return null;
    }
    """
}
