import Foundation
import Testing
import zlib
import OrZenVoiceCore

/// Deflated ZIP entries of offline models: a file whose inflated size crosses the extractor's
/// output buffer must come out whole, and a damaged entry must fail instead of leaving a short file.
@Suite struct VoiceArchiveTests {
    @Test(arguments: [0, 65_536, 65_537, 66_000, 131_072, 131_073])
    func deflatedEntryAcrossBufferSizeIsWhole(size: Int) throws {
        let dir = try Self.tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        // A uniform run compresses into a single tiny chunk, so zlib consumes all input bytes
        // (`avail_in == 0`) on the call that fills the 64 KB output buffer while more bytes remain.
        let payload = Data(repeating: 0x41, count: size)
        let zip = dir.appendingPathComponent("model.zip")
        try DeflatedZip.make(name: "tokens.txt", payload: payload).write(to: zip)

        let out = dir.appendingPathComponent("out", isDirectory: true)
        _ = try VoiceArchiveExtractor.extract(archiveURL: zip, format: .zip, to: out)
        #expect(try Data(contentsOf: out.appendingPathComponent("tokens.txt")) == payload)
    }

    @Test func damagedDeflatedEntryFails() throws {
        let dir = try Self.tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let payload = Data((0..<70_000).map { UInt8($0 % 7) })

        let wrongSize = dir.appendingPathComponent("wrong-size.zip")
        try DeflatedZip.make(name: "a.bin", payload: payload, declaredSize: UInt32(payload.count + 1)).write(to: wrongSize)
        #expect(throws: Error.self) {
            _ = try VoiceArchiveExtractor.extract(archiveURL: wrongSize, format: .zip, to: dir.appendingPathComponent("o1"))
        }

        let noEnd = dir.appendingPathComponent("no-end.zip")
        try DeflatedZip.make(name: "a.bin", payload: payload, finish: false).write(to: noEnd)
        #expect(throws: Error.self) {
            _ = try VoiceArchiveExtractor.extract(archiveURL: noEnd, format: .zip, to: dir.appendingPathComponent("o2"))
        }
    }

    private static func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-archive-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
}

/// One-entry ZIP whose entry is raw-deflated (method 8).
private enum DeflatedZip {
    static func make(name: String, payload: Data, declaredSize: UInt32? = nil, finish: Bool = true) -> Data {
        let compressed = deflateRaw(payload, finish: finish)
        let nameData = Data(name.utf8)
        let crc = UInt32(payload.withUnsafeBytes { crc32(0, $0.bindMemory(to: Bytef.self).baseAddress, uInt(payload.count)) })
        let uncompressed = declaredSize ?? UInt32(payload.count)

        var out = Data()
        le32(&out, 0x04034B50)
        le16(&out, 20); le16(&out, 0); le16(&out, 8)
        le16(&out, 0); le16(&out, 0)
        le32(&out, crc); le32(&out, UInt32(compressed.count)); le32(&out, uncompressed)
        le16(&out, UInt16(nameData.count)); le16(&out, 0)
        out.append(nameData)
        out.append(compressed)

        var central = Data()
        le32(&central, 0x02014B50)
        le16(&central, 20); le16(&central, 20); le16(&central, 0); le16(&central, 8)
        le16(&central, 0); le16(&central, 0)
        le32(&central, crc); le32(&central, UInt32(compressed.count)); le32(&central, uncompressed)
        le16(&central, UInt16(nameData.count)); le16(&central, 0); le16(&central, 0)
        le16(&central, 0); le16(&central, 0)
        le32(&central, 0); le32(&central, 0)
        central.append(nameData)

        let cdOffset = UInt32(out.count)
        out.append(central)
        le32(&out, 0x06054B50)
        le16(&out, 0); le16(&out, 0); le16(&out, 1); le16(&out, 1)
        le32(&out, UInt32(central.count)); le32(&out, cdOffset)
        le16(&out, 0)
        return out
    }

    /// `finish: false` flushes without the final block, as a stream cut short would end.
    private static func deflateRaw(_ input: Data, finish: Bool) -> Data {
        var stream = z_stream()
        deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, -MAX_WBITS, 8, Z_DEFAULT_STRATEGY,
                      ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        defer { deflateEnd(&stream) }
        var output = Data()
        var buf = [UInt8](repeating: 0, count: 16_384)
        input.withUnsafeBytes { raw in
            stream.next_in = UnsafeMutablePointer(mutating: raw.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(input.count)
            repeat {
                let cap = buf.count
                let produced: Int = buf.withUnsafeMutableBytes { outRaw in
                    stream.next_out = outRaw.bindMemory(to: Bytef.self).baseAddress
                    stream.avail_out = uInt(cap)
                    _ = deflate(&stream, finish ? Z_FINISH : Z_SYNC_FLUSH)
                    return cap - Int(stream.avail_out)
                }
                output.append(contentsOf: buf[0..<produced])
            } while stream.avail_out == 0
        }
        return output
    }

    private static func le16(_ data: inout Data, _ v: UInt16) {
        withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) }
    }
    private static func le32(_ data: inout Data, _ v: UInt32) {
        withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) }
    }
}
