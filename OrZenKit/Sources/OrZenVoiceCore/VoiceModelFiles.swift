import COrZenONNX
import Foundation
import zlib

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

/// Pure-native streaming archive extractor for ZIP, tar.gz, and tar.bz2 (works identically on macOS
/// and iOS with zero subprocesses). Blocks path traversal, symlinks, and zip bombs (> 4 GB).
public enum VoiceArchiveExtractor {
    private static let maxTotalBytes: UInt64 = 4 * 1024 * 1024 * 1024

    public static func extract(
        archiveURL: URL,
        format: VoiceModelExtractFormat,
        to destDir: URL,
        shouldCancel: (@Sendable () -> Bool)? = nil
    ) throws {
        if shouldCancel?() == true { throw CancellationError() }
        switch format {
        case .none:
            return
        case .zip:
            _ = try extractZip(from: archiveURL, to: destDir, shouldCancel: shouldCancel)
        case .tarGz:
            try extractTarGz(from: archiveURL, to: destDir, shouldCancel: shouldCancel)
        case .tarBz2:
            try extractTarBz2(from: archiveURL, to: destDir, shouldCancel: shouldCancel)
        }
    }

    // MARK: ZIP (Store & Deflate, standard + ZIP64)

    @discardableResult
    public static func extractZip(
        from zipURL: URL,
        to destDir: URL,
        onlyEntries: Set<String>? = nil,
        shouldCancel: (@Sendable () -> Bool)? = nil
    ) throws -> [String] {
        let sandbox = try VoiceModelSandbox(rootURL: destDir, isCancelled: shouldCancel)
        let fh = try FileHandle(forReadingFrom: zipURL)
        defer { try? fh.close() }
        let fileSize = try fh.seekToEnd()
        guard fileSize >= 22 else { throw VoiceServiceError("压缩包格式无效") }

        let tailLen = min(fileSize, 65_557)
        try fh.seek(toOffset: fileSize - tailLen)
        guard let tail = try fh.read(upToCount: Int(tailLen)) else { throw VoiceServiceError("无法读取压缩包目录") }

        // Locate End of Central Directory record (0x06054b50)
        var eocdPos = -1
        if tail.count >= 22 {
            var i = tail.count - 22
            while i >= 0 {
                if tail[i] == 0x50 && tail[i + 1] == 0x4b && tail[i + 2] == 0x05 && tail[i + 3] == 0x06 {
                    eocdPos = i
                    break
                }
                i -= 1
            }
        }
        guard eocdPos >= 0 else { throw VoiceServiceError("无效的 ZIP 压缩包") }

        var cdCount = UInt64(readU16(tail, eocdPos + 10))
        var cdSize = UInt64(readU32(tail, eocdPos + 12))
        var cdOffset = UInt64(readU32(tail, eocdPos + 16))

        // Handle ZIP64 End of Central Directory locator if present right before EOCD
        if (cdOffset == 0xFFFF_FFFF || cdSize == 0xFFFF_FFFF || cdCount == 0xFFFF), eocdPos >= 20 {
            let loc = eocdPos - 20
            if tail[loc] == 0x50 && tail[loc + 1] == 0x4b && tail[loc + 2] == 0x06 && tail[loc + 3] == 0x07 {
                let z64Off = readU64(tail, loc + 8)
                try fh.seek(toOffset: z64Off)
                if let z64 = try fh.read(upToCount: 56), z64.count == 56,
                   z64[0] == 0x50, z64[1] == 0x4b, z64[2] == 0x06, z64[3] == 0x06 {
                    cdCount = readU64(z64, 32)
                    cdSize = readU64(z64, 40)
                    cdOffset = readU64(z64, 48)
                }
            }
        }
        guard cdOffset + cdSize <= fileSize, cdSize <= 64 * 1024 * 1024 else {
            throw VoiceServiceError("ZIP 目录表损坏")
        }

        try fh.seek(toOffset: cdOffset)
        guard let cd = try fh.read(upToCount: Int(cdSize)), cd.count == Int(cdSize) else {
            throw VoiceServiceError("无法读取 ZIP 目录表")
        }

        var cursor = 0
        var totalWritten: UInt64 = 0
        var extracted: [String] = []
        for _ in 0..<cdCount {
            if shouldCancel?() == true || !FileManager.default.fileExists(atPath: sandbox.rootURL.path) {
                throw CancellationError()
            }
            guard cursor + 46 <= cd.count,
                  cd[cursor] == 0x50, cd[cursor + 1] == 0x4b, cd[cursor + 2] == 0x01, cd[cursor + 3] == 0x02 else {
                throw VoiceServiceError("ZIP 目录条目损坏")
            }
            let method = readU16(cd, cursor + 10)
            var compSize = UInt64(readU32(cd, cursor + 20))
            var uncompSize = UInt64(readU32(cd, cursor + 24))
            let nameLen = Int(readU16(cd, cursor + 28))
            let extraLen = Int(readU16(cd, cursor + 30))
            let commentLen = Int(readU16(cd, cursor + 32))
            let extAttrs = readU32(cd, cursor + 38)
            var localOff = UInt64(readU32(cd, cursor + 42))
            let nameStart = cursor + 46
            guard nameStart + nameLen + extraLen + commentLen <= cd.count else {
                throw VoiceServiceError("ZIP 条目长度越界")
            }
            let rawName = String(decoding: cd[nameStart..<(nameStart + nameLen)], as: UTF8.self)
            let extraStart = nameStart + nameLen
            if compSize == 0xFFFF_FFFF || uncompSize == 0xFFFF_FFFF || localOff == 0xFFFF_FFFF {
                parseZip64Extra(cd, start: extraStart, length: extraLen, uncomp: &uncompSize, comp: &compSize, offset: &localOff)
            }
            cursor = nameStart + nameLen + extraLen + commentLen

            // Reject symlinks; skip directory entries.
            let unixMode = (extAttrs >> 16) & 0xF000
            if unixMode == 0xA000 {
                throw VoiceServiceError("压缩包包含不允许的符号链接")
            }
            if rawName.hasSuffix("/") { continue }
            let cleanName = try validateArchiveEntryPath(rawName)
            guard !cleanName.isEmpty else { continue }
            if let onlyEntries, !onlyEntries.contains(cleanName), !onlyEntries.contains((cleanName as NSString).lastPathComponent) {
                continue
            }

            let outURL = try sandbox.resolve(cleanName)
            try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard localOff + 30 <= fileSize else { throw VoiceServiceError("ZIP 数据偏移越界") }
            try fh.seek(toOffset: localOff)
            guard let lfh = try fh.read(upToCount: 30), lfh.count == 30,
                  lfh[0] == 0x50, lfh[1] == 0x4b, lfh[2] == 0x03, lfh[3] == 0x04 else {
                throw VoiceServiceError("ZIP 条目头损坏")
            }
            let lNameLen = UInt64(readU16(lfh, 26))
            let lExtraLen = UInt64(readU16(lfh, 28))
            let dataOff = localOff + 30 + lNameLen + lExtraLen
            guard dataOff + compSize <= fileSize else { throw VoiceServiceError("ZIP 条目数据截断") }
            try fh.seek(toOffset: dataOff)

            FileManager.default.createFile(atPath: outURL.path, contents: nil)
            let outFH = try FileHandle(forWritingTo: outURL)
            defer { try? outFH.close() }

            let written: UInt64
            if method == 0 {
                written = try streamCopy(from: fh, to: outFH, count: compSize, budget: maxTotalBytes - totalWritten, shouldCancel: shouldCancel)
            } else if method == 8 {
                written = try streamInflateRaw(from: fh, compSize: compSize, to: outFH, budget: maxTotalBytes - totalWritten, shouldCancel: shouldCancel)
            } else {
                throw VoiceServiceError("不支持的 ZIP 压缩方式：\(method)")
            }
            totalWritten += written
            extracted.append(cleanName)
        }
        return extracted
    }

    // MARK: TAR (.tar.gz and .tar.bz2)

    private static func extractTarGz(from gzURL: URL, to destDir: URL, shouldCancel: (@Sendable () -> Bool)?) throws {
        guard let gz = gzopen(gzURL.path, "rb") else {
            throw VoiceServiceError("无法打开 gzip 压缩包")
        }
        defer { gzclose(gz) }
        try extractTarStream(to: destDir, shouldCancel: shouldCancel) { buf, cap in
            if shouldCancel?() == true { throw CancellationError() }
            let n = gzread(gz, buf, UInt32(cap))
            if n < 0 { throw VoiceServiceError("gzip 解压失败") }
            return Int(n)
        }
    }

    private static func extractTarBz2(from bz2URL: URL, to destDir: URL, shouldCancel: (@Sendable () -> Bool)?) throws {
        var errPtr: UnsafeMutablePointer<CChar>?
        guard let reader = orzen_bz2_open(bz2URL.path, &errPtr) else {
            let msg = takeCString(errPtr) ?? "无法打开 bzip2 压缩包"
            throw VoiceServiceError(msg)
        }
        defer { orzen_bz2_close(reader) }
        try extractTarStream(to: destDir, shouldCancel: shouldCancel) { buf, cap in
            if shouldCancel?() == true { throw CancellationError() }
            var readErr: UnsafeMutablePointer<CChar>?
            let n = orzen_bz2_read(reader, buf, Int32(cap), &readErr)
            if n < 0 {
                throw VoiceServiceError(takeCString(readErr) ?? "bzip2 解压失败")
            }
            return Int(n)
        }
    }

    private static func extractTarStream(
        to destDir: URL,
        shouldCancel: (@Sendable () -> Bool)?,
        readChunk: (UnsafeMutableRawPointer, Int) throws -> Int
    ) throws {
        let sandbox = try VoiceModelSandbox(rootURL: destDir, isCancelled: shouldCancel)
        var totalWritten: UInt64 = 0
        var header = [UInt8](repeating: 0, count: 512)
        var pendingLongName: String?
        var scratch = [UInt8](repeating: 0, count: 65_536)

        func readExact(_ dst: UnsafeMutableRawPointer, _ count: Int) throws -> Bool {
            var got = 0
            while got < count {
                let n = try readChunk(dst.advanced(by: got), count - got)
                if n == 0 {
                    if got == 0 { return false }
                    throw VoiceServiceError("TAR 压缩包数据截断")
                }
                got += n
            }
            return true
        }

        func skipExact(_ count: UInt64) throws {
            var rem = count
            while rem > 0 {
                let want = Int(min(rem, UInt64(scratch.count)))
                let ok = try scratch.withUnsafeMutableBytes { try readExact($0.baseAddress!, want) }
                if !ok { throw VoiceServiceError("TAR 压缩包数据截断") }
                rem -= UInt64(want)
            }
        }

        while true {
            if shouldCancel?() == true || !FileManager.default.fileExists(atPath: sandbox.rootURL.path) {
                throw CancellationError()
            }
            let hasHeader = try header.withUnsafeMutableBytes { try readExact($0.baseAddress!, 512) }
            if !hasHeader || header.allSatisfy({ $0 == 0 }) { break }

            let typeFlag = header[156]
            let size = parseTarOctal(header, offset: 124, length: 12)
            let pad = (512 - (size % 512)) % 512

            // GNU long name ('L')
            if typeFlag == UInt8(ascii: "L"), size <= 65_536 {
                var buf = [UInt8](repeating: 0, count: Int(size))
                _ = try buf.withUnsafeMutableBytes { try readExact($0.baseAddress!, Int(size)) }
                if pad > 0 { try skipExact(pad) }
                pendingLongName = parseCString(buf)
                continue
            }
            // PAX extended header ('x')
            if typeFlag == UInt8(ascii: "x"), size <= 65_536 {
                var buf = [UInt8](repeating: 0, count: Int(size))
                _ = try buf.withUnsafeMutableBytes { try readExact($0.baseAddress!, Int(size)) }
                if pad > 0 { try skipExact(pad) }
                if let paxPath = parsePaxPath(Data(buf)) { pendingLongName = paxPath }
                continue
            }

            let rawName: String
            if let long = pendingLongName {
                rawName = long
                pendingLongName = nil
            } else {
                let name = parseCString(Array(header[0..<100]))
                let prefix = parseCString(Array(header[345..<500]))
                rawName = prefix.isEmpty ? name : "\(prefix)/\(name)"
            }

            // Reject symlinks ('2') and hardlinks ('1'); only extract regular files ('0' or 0).
            if typeFlag == UInt8(ascii: "2") || typeFlag == UInt8(ascii: "1") {
                throw VoiceServiceError("压缩包包含不允许的链接条目")
            }
            guard typeFlag == 0 || typeFlag == UInt8(ascii: "0") else {
                if size + pad > 0 { try skipExact(size + pad) }
                continue
            }
            let cleanName = try validateArchiveEntryPath(rawName)
            guard !cleanName.isEmpty else {
                if size + pad > 0 { try skipExact(size + pad) }
                continue
            }
            guard totalWritten + size <= maxTotalBytes else {
                throw VoiceServiceError("解压内容超过大小限制")
            }

            let outURL = try sandbox.resolve(cleanName)
            try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: outURL.path, contents: nil)
            let outFH = try FileHandle(forWritingTo: outURL)
            defer { try? outFH.close() }

            var rem = size
            while rem > 0 {
                let want = Int(min(rem, UInt64(scratch.count)))
                let ok = try scratch.withUnsafeMutableBytes { try readExact($0.baseAddress!, want) }
                if !ok { throw VoiceServiceError("TAR 文件数据截断") }
                try outFH.write(contentsOf: Data(scratch[0..<want]))
                rem -= UInt64(want)
                totalWritten += UInt64(want)
            }
            if pad > 0 { try skipExact(pad) }
        }
    }

    // MARK: Helpers

    private static func streamCopy(
        from src: FileHandle,
        to dst: FileHandle,
        count: UInt64,
        budget: UInt64,
        shouldCancel: (@Sendable () -> Bool)?
    ) throws -> UInt64 {
        guard count <= budget else { throw VoiceServiceError("解压内容超过大小限制") }
        var rem = count
        while rem > 0 {
            if shouldCancel?() == true { throw CancellationError() }
            let want = Int(min(rem, 65_536))
            guard let chunk = try src.read(upToCount: want), !chunk.isEmpty else {
                throw VoiceServiceError("ZIP 条目数据截断")
            }
            try dst.write(contentsOf: chunk)
            rem -= UInt64(chunk.count)
        }
        return count
    }

    private static func streamInflateRaw(
        from src: FileHandle,
        compSize: UInt64,
        to dst: FileHandle,
        budget: UInt64,
        shouldCancel: (@Sendable () -> Bool)?
    ) throws -> UInt64 {
        var stream = z_stream()
        guard inflateInit2_(&stream, -MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
            throw VoiceServiceError("无法初始化解压流")
        }
        defer { inflateEnd(&stream) }

        var remaining = compSize
        let outCap = 65_536
        var outBuf = [UInt8](repeating: 0, count: outCap)
        var total: UInt64 = 0
        while remaining > 0 {
            if shouldCancel?() == true { throw CancellationError() }
            let want = Int(min(remaining, 65_536))
            guard let inChunk = try src.read(upToCount: want), !inChunk.isEmpty else {
                throw VoiceServiceError("ZIP 压缩数据截断")
            }
            remaining -= UInt64(inChunk.count)
            try inChunk.withUnsafeBytes { rawIn in
                stream.next_in = UnsafeMutablePointer<Bytef>(mutating: rawIn.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(inChunk.count)
                while stream.avail_in > 0 {
                    if shouldCancel?() == true { throw CancellationError() }
                    let status: Int32 = outBuf.withUnsafeMutableBytes { rawOut in
                        stream.next_out = rawOut.bindMemory(to: Bytef.self).baseAddress
                        stream.avail_out = uInt(outCap)
                        return inflate(&stream, Z_NO_FLUSH)
                    }
                    let produced = outCap - Int(stream.avail_out)
                    if produced > 0 {
                        total += UInt64(produced)
                        guard total <= budget else { throw VoiceServiceError("解压内容超过大小限制") }
                        try dst.write(contentsOf: Data(outBuf[0..<produced]))
                    }
                    if status == Z_STREAM_END { return }
                    if status != Z_OK && status != Z_BUF_ERROR {
                        throw VoiceServiceError("ZIP 解压数据损坏")
                    }
                }
            }
        }
        return total
    }

    private static func validateArchiveEntryPath(_ raw: String) throws -> String {
        let p = raw.replacingOccurrences(of: "\\", with: "/")
        if p.contains("\0") || p.hasPrefix("/") {
            throw VoiceServiceError("压缩包包含非法路径")
        }
        var trimmed = p
        while trimmed.hasPrefix("./") { trimmed.removeFirst(2) }
        if trimmed.isEmpty || trimmed == "." { return "" }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: true)
        if parts.isEmpty { return "" }
        for part in parts {
            if part == ".." || part == "." {
                throw VoiceServiceError("压缩包包含非法路径")
            }
        }
        return parts.joined(separator: "/")
    }

    private static func readU16(_ d: Data, _ off: Int) -> UInt16 {
        UInt16(d[off]) | (UInt16(d[off + 1]) << 8)
    }

    private static func readU32(_ d: Data, _ off: Int) -> UInt32 {
        UInt32(d[off]) | (UInt32(d[off + 1]) << 8) | (UInt32(d[off + 2]) << 16) | (UInt32(d[off + 3]) << 24)
    }

    private static func readU64(_ d: Data, _ off: Int) -> UInt64 {
        UInt64(readU32(d, off)) | (UInt64(readU32(d, off + 4)) << 32)
    }

    private static func parseZip64Extra(_ d: Data, start: Int, length: Int, uncomp: inout UInt64, comp: inout UInt64, offset: inout UInt64) {
        var i = start
        let end = start + length
        while i + 4 <= end {
            let tag = readU16(d, i)
            let sz = Int(readU16(d, i + 2))
            i += 4
            if tag == 0x0001, i + sz <= end {
                var p = i
                if uncomp == 0xFFFF_FFFF, p + 8 <= i + sz { uncomp = readU64(d, p); p += 8 }
                if comp == 0xFFFF_FFFF, p + 8 <= i + sz { comp = readU64(d, p); p += 8 }
                if offset == 0xFFFF_FFFF, p + 8 <= i + sz { offset = readU64(d, p) }
                return
            }
            i += sz
        }
    }

    private static func parseTarOctal(_ header: [UInt8], offset: Int, length: Int) -> UInt64 {
        if (header[offset] & 0x80) != 0 {
            var v: UInt64 = 0
            for i in 1..<length { v = (v << 8) | UInt64(header[offset + i]) }
            return v
        }
        let s = String(decoding: header[offset..<(offset + length)], as: UTF8.self)
            .trimmingCharacters(in: CharacterSet(charactersIn: " \0\r\n"))
        return UInt64(s, radix: 8) ?? 0
    }

    private static func parseCString(_ bytes: [UInt8]) -> String {
        let end = bytes.firstIndex(of: 0) ?? bytes.count
        return String(decoding: bytes[0..<end], as: UTF8.self)
    }

    private static func parsePaxPath(_ data: Data) -> String? {
        let text = String(decoding: data, as: UTF8.self)
        for line in text.split(separator: "\n") {
            if let range = line.range(of: " path=") {
                return String(line[range.upperBound...])
            }
        }
        return nil
    }

    private static func takeCString(_ ptr: UnsafeMutablePointer<CChar>?) -> String? {
        guard let ptr else { return nil }
        defer { orzen_ort_free_string(ptr) }
        return String(cString: ptr)
    }
}
