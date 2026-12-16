import Foundation
import zlib

enum TestArchiveBuilder {
    enum TarEntry {
        case file(name: String, data: Data)
        case symlink(name: String, target: String)
    }

    static func makeZip(entries: [(String, Data)]) -> Data {
        var out = Data()
        var central = Data()
        for (name, data) in entries {
            let nameData = Data(name.utf8)
            let localOffset = UInt32(out.count)
            let crc = UInt32(data.withUnsafeBytes { raw -> uLong in
                let ptr = raw.bindMemory(to: Bytef.self).baseAddress
                return crc32(0, ptr, uInt(data.count))
            })
            let sz = UInt32(data.count)

            appendLE32(&out, 0x04034B50)
            appendLE16(&out, 20); appendLE16(&out, 0); appendLE16(&out, 0) // store
            appendLE16(&out, 0); appendLE16(&out, 0)
            appendLE32(&out, crc); appendLE32(&out, sz); appendLE32(&out, sz)
            appendLE16(&out, UInt16(nameData.count)); appendLE16(&out, 0)
            out.append(nameData)
            out.append(data)

            appendLE32(&central, 0x02014B50)
            appendLE16(&central, 20); appendLE16(&central, 20); appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE32(&central, crc); appendLE32(&central, sz); appendLE32(&central, sz)
            appendLE16(&central, UInt16(nameData.count)); appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE32(&central, 0); appendLE32(&central, localOffset)
            central.append(nameData)
        }
        let cdOffset = UInt32(out.count)
        out.append(central)
        appendLE32(&out, 0x06054B50)
        appendLE16(&out, 0); appendLE16(&out, 0)
        appendLE16(&out, UInt16(entries.count)); appendLE16(&out, UInt16(entries.count))
        appendLE32(&out, UInt32(central.count)); appendLE32(&out, cdOffset)
        appendLE16(&out, 0)
        return out
    }

    static func makeTar(entries: [TarEntry]) -> Data {
        var out = Data()
        for entry in entries {
            var header = Data(count: 512)
            let name: String
            let typeFlag: UInt8
            let linkName: String
            let payload: Data
            switch entry {
            case .file(let n, let d):
                name = n; typeFlag = 0x30; linkName = ""; payload = d
            case .symlink(let n, let t):
                name = n; typeFlag = 0x32; linkName = t; payload = Data()
            }
            writeASCII(&header, offset: 0, maxLen: 100, text: name)
            writeASCII(&header, offset: 100, maxLen: 8, text: "0000644")
            writeASCII(&header, offset: 108, maxLen: 8, text: "0000000")
            writeASCII(&header, offset: 116, maxLen: 8, text: "0000000")
            writeASCII(&header, offset: 124, maxLen: 12, text: String(format: "%011o", payload.count))
            writeASCII(&header, offset: 136, maxLen: 12, text: "00000000000")
            for i in 148..<156 { header[i] = 0x20 }
            header[156] = typeFlag
            if !linkName.isEmpty { writeASCII(&header, offset: 157, maxLen: 100, text: linkName) }
            writeASCII(&header, offset: 257, maxLen: 6, text: "ustar")
            header[263] = 0x30; header[264] = 0x30
            let sum = header.reduce(0) { $0 + Int($1) }
            writeASCII(&header, offset: 148, maxLen: 7, text: String(format: "%06o", sum))
            header[155] = 0x20
            out.append(header)
            if !payload.isEmpty {
                out.append(payload)
                let rem = payload.count % 512
                if rem != 0 { out.append(Data(count: 512 - rem)) }
            }
        }
        out.append(Data(count: 1024))
        return out
    }

    static func gzip(_ input: Data) -> Data {
        var stream = z_stream()
        deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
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
                    _ = deflate(&stream, Z_FINISH)
                    return cap - Int(stream.avail_out)
                }
                if produced > 0 { output.append(contentsOf: buf[0..<produced]) }
            } while stream.avail_out == 0
        }
        return output
    }

    private static func writeASCII(_ data: inout Data, offset: Int, maxLen: Int, text: String) {
        let bytes = Array(text.utf8.prefix(maxLen))
        for (i, b) in bytes.enumerated() { data[offset + i] = b }
    }
    private static func appendLE16(_ data: inout Data, _ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    private static func appendLE32(_ data: inout Data, _ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}
