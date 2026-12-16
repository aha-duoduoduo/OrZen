import COrZenONNX
import Foundation
import zlib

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
                guard compSize == uncompSize else { throw VoiceServiceError("ZIP 条目大小与声明不符") }
                written = try streamCopy(from: fh, to: outFH, count: compSize, budget: maxTotalBytes - totalWritten, shouldCancel: shouldCancel)
            } else if method == 8 {
                written = try streamInflateRaw(
                    from: fh,
                    compSize: compSize,
                    expectedSize: uncompSize,
                    to: outFH,
                    budget: maxTotalBytes - totalWritten,
                    shouldCancel: shouldCancel
                )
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
        expectedSize: UInt64,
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
        var reachedEnd = false

        while !reachedEnd {
            if shouldCancel?() == true { throw CancellationError() }
            let inChunk: Data
            if remaining > 0 {
                let want = Int(min(remaining, 65_536))
                guard let chunk = try src.read(upToCount: want), !chunk.isEmpty else {
                    throw VoiceServiceError("ZIP 压缩数据截断")
                }
                remaining -= UInt64(chunk.count)
                inChunk = chunk
            } else {
                inChunk = Data()
            }
            try inChunk.withUnsafeBytes { rawIn in
                stream.next_in = UnsafeMutablePointer<Bytef>(mutating: rawIn.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(inChunk.count)
                while true {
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
                    if status == Z_STREAM_END {
                        reachedEnd = true
                        break
                    }
                    if status == Z_BUF_ERROR {
                        break
                    }
                    if status != Z_OK {
                        throw VoiceServiceError("ZIP 解压数据损坏")
                    }
                    // Keep inflating while output filled up: zlib can still hold decoded bytes
                    // even after `avail_in` reaches zero.
                    if stream.avail_in == 0 && stream.avail_out > 0 {
                        break
                    }
                }
            }
            if !reachedEnd && remaining == 0 {
                break
            }
        }
        guard reachedEnd else {
            throw VoiceServiceError("ZIP 压缩数据不完整")
        }
        guard total == expectedSize else {
            throw VoiceServiceError("ZIP 解压大小与声明不符")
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
