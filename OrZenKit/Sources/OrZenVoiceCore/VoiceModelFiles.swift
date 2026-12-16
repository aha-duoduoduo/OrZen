import Foundation

/// Path-confined file accessor for a single custom recognition service's `models/` directory.
/// Rejects path traversal, absolute paths, and symlinks escaping `rootURL`.
public final class VoiceModelSandbox: @unchecked Sendable {
    public let rootURL: URL
    private let canonicalRootPath: String
    private let isCancelled: (@Sendable () -> Bool)?

    public init(rootURL: URL, isCancelled: (@Sendable () -> Bool)? = nil) throws {
        try FileManager.default.createDirectory(at: rootURL, withIntermediateDirectories: true)
        let resolved = rootURL.resolvingSymlinksInPath().standardizedFileURL
        self.rootURL = resolved
        let path = resolved.path
        self.canonicalRootPath = path.hasSuffix("/") ? path : path + "/"
        self.isCancelled = isCancelled
    }

    private func ensureActiveForWrite() throws {
        if isCancelled?() == true {
            throw CancellationError()
        }
        guard FileManager.default.fileExists(atPath: rootURL.path) else {
            throw CancellationError()
        }
    }

    public func resolve(_ relPath: String, allowRoot: Bool = false) throws -> URL {
        let trimmed = relPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if allowRoot { return rootURL }
            throw VoiceServiceError("模型文件路径不能为空")
        }
        if trimmed.hasPrefix("/") || trimmed.hasPrefix("\\") || trimmed.contains("\0") {
            throw VoiceServiceError("不允许访问模型目录以外的路径")
        }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        for p in parts where p == ".." || p == "." || p.isEmpty {
            throw VoiceServiceError("不允许访问模型目录以外的路径")
        }
        let candidate = rootURL.appendingPathComponent(trimmed).standardizedFileURL
        // Verify existing ancestor chain has no symlink escaping the sandbox root.
        var probe = candidate
        while !FileManager.default.fileExists(atPath: probe.path) && probe.path != rootURL.path {
            let parent = probe.deletingLastPathComponent()
            if parent.path == probe.path { break }
            probe = parent
        }
        let resolvedProbe = probe.resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedProbe == rootURL.path || resolvedProbe.hasPrefix(canonicalRootPath) else {
            throw VoiceServiceError("检测到越界路径访问")
        }
        let fullResolved = candidate.resolvingSymlinksInPath().standardizedFileURL.path
        guard fullResolved == rootURL.path || fullResolved.hasPrefix(canonicalRootPath) else {
            throw VoiceServiceError("检测到越界路径访问")
        }
        return candidate
    }

    public func list(relDir: String = "") throws -> [String] {
        let dir = try resolve(relDir, allowRoot: true)
        guard let items = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return [] }
        return items.filter { !$0.hasPrefix(".") }.sorted()
    }

    public func exists(_ relPath: String) -> Bool {
        guard let url = try? resolve(relPath) else { return false }
        return FileManager.default.fileExists(atPath: url.path)
    }

    public func stat(_ relPath: String) -> (exists: Bool, isDirectory: Bool, size: Int64) {
        guard let url = try? resolve(relPath) else { return (false, false, 0) }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else {
            return (false, false, 0)
        }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        return (true, isDir.boolValue, size)
    }

    public func readBytes(_ relPath: String, offset: Int64? = nil, length: Int? = nil) throws -> Data {
        let url = try resolve(relPath)
        let fh = try FileHandle(forReadingFrom: url)
        defer { try? fh.close() }
        if let offset, offset > 0 {
            try fh.seek(toOffset: UInt64(offset))
        }
        if let length {
            if length <= 0 { return Data() }
            return try fh.read(upToCount: length) ?? Data()
        }
        return try fh.readToEnd() ?? Data()
    }

    public func readText(_ relPath: String) throws -> String {
        let data = try readBytes(relPath)
        return String(decoding: data, as: UTF8.self)
    }

    public func writeBytes(_ relPath: String, data: Data) throws {
        try ensureActiveForWrite()
        let url = try resolve(relPath)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try ensureActiveForWrite()
        try data.write(to: url, options: .atomic)
    }

    public func appendBytes(_ relPath: String, data: Data) throws -> Int64 {
        try ensureActiveForWrite()
        let url = try resolve(relPath)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try ensureActiveForWrite()
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let fh = try FileHandle(forUpdating: url)
        defer { try? fh.close() }
        let startOffset = try fh.seekToEnd()
        try fh.write(contentsOf: data)
        return Int64(startOffset)
    }

    public func remove(_ relPath: String) throws {
        if isCancelled?() == true { throw CancellationError() }
        let url = try resolve(relPath)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    /// Streams a byte slice directly between two files in the sandbox without loading into JS heap.
    public func copySlice(srcRel: String, offset: Int64, length: Int64, dstRel: String, append: Bool) throws -> Int64 {
        try ensureActiveForWrite()
        guard offset >= 0, length >= 0 else { throw VoiceServiceError("无效的文件拷贝偏移或长度") }
        let srcURL = try resolve(srcRel)
        let dstURL = try resolve(dstRel)
        try FileManager.default.createDirectory(at: dstURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try ensureActiveForWrite()

        let srcFH = try FileHandle(forReadingFrom: srcURL)
        defer { try? srcFH.close() }
        try srcFH.seek(toOffset: UInt64(offset))

        if !append || !FileManager.default.fileExists(atPath: dstURL.path) {
            FileManager.default.createFile(atPath: dstURL.path, contents: nil)
        }
        let dstFH = try FileHandle(forUpdating: dstURL)
        defer { try? dstFH.close() }
        let writeOffset = append ? try dstFH.seekToEnd() : 0
        if !append { try dstFH.truncate(atOffset: 0) }

        var remaining = length
        let chunkSize = 1024 * 1024
        while remaining > 0 {
            try ensureActiveForWrite()
            let want = Int(min(remaining, Int64(chunkSize)))
            guard let chunk = try srcFH.read(upToCount: want), !chunk.isEmpty else {
                throw VoiceServiceError("源文件数据截断")
            }
            try dstFH.write(contentsOf: chunk)
            remaining -= Int64(chunk.count)
        }
        return Int64(writeOffset)
    }

    /// Native 2D int8 matrix transpose `[rows, cols] -> [cols, rows]` directly from `srcRel` into `dstRel`.
    public func transposeInt8(srcRel: String, offset: Int64, rows: Int, cols: Int, dstRel: String, append: Bool) throws -> Int64 {
        try ensureActiveForWrite()
        guard offset >= 0, rows > 0, cols > 0 else { throw VoiceServiceError("无效的矩阵转置参数") }
        let (total, overflow) = rows.multipliedReportingOverflow(by: cols)
        guard !overflow, total <= 512 * 1024 * 1024 else { throw VoiceServiceError("矩阵大小超出限制") }
        let srcURL = try resolve(srcRel)
        let dstURL = try resolve(dstRel)
        try FileManager.default.createDirectory(at: dstURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try ensureActiveForWrite()

        let srcFH = try FileHandle(forReadingFrom: srcURL)
        defer { try? srcFH.close() }
        try srcFH.seek(toOffset: UInt64(offset))
        guard let srcData = try srcFH.read(upToCount: total), srcData.count == total else {
            throw VoiceServiceError("权重数据长度不足")
        }

        var transposed = Data(count: total)
        srcData.withUnsafeBytes { rawSrc in
            transposed.withUnsafeMutableBytes { rawDst in
                let s = rawSrc.bindMemory(to: UInt8.self).baseAddress!
                let d = rawDst.bindMemory(to: UInt8.self).baseAddress!
                // Blocked 32x32 cache-friendly transpose
                let block = 32
                var r0 = 0
                while r0 < rows {
                    let r1 = min(r0 + block, rows)
                    var c0 = 0
                    while c0 < cols {
                        let c1 = min(c0 + block, cols)
                        for r in r0..<r1 {
                            let sr = r * cols
                            for c in c0..<c1 {
                                d[c * rows + r] = s[sr + c]
                            }
                        }
                        c0 += block
                    }
                    r0 += block
                }
            }
        }

        if !append || !FileManager.default.fileExists(atPath: dstURL.path) {
            FileManager.default.createFile(atPath: dstURL.path, contents: nil)
        }
        let dstFH = try FileHandle(forUpdating: dstURL)
        defer { try? dstFH.close() }
        let writeOffset = append ? try dstFH.seekToEnd() : 0
        if !append { try dstFH.truncate(atOffset: 0) }
        try dstFH.write(contentsOf: transposed)
        return Int64(writeOffset)
    }

    public func extractZip(srcRel: String, dstRelDir: String, onlyEntries: Set<String>? = nil) throws -> [String] {
        try ensureActiveForWrite()
        let srcURL = try resolve(srcRel)
        let dstURL = try resolve(dstRelDir, allowRoot: true)
        return try VoiceArchiveExtractor.extractZip(from: srcURL, to: dstURL, onlyEntries: onlyEntries, shouldCancel: isCancelled)
    }
}
