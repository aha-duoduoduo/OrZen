import CoreGraphics
import Darwin
import Foundation

/// Size limits and tiling for Mermaid diagrams, shared by the Mac and phone apps.
/// Diagrams past these limits fall back to source code so an abnormal layout (such as 65535x65535
/// in sankey/xychart/radar or a runaway graph) never floods layers, blows up WebKit or sticks in
/// the size cache. With 512-point tiles, 12 288 per side and 32 000 000 sq pt cap any diagram at
/// most 144 tiles while keeping the media viewer (8192 px / 16M px) at >= 0.67 px/pt and leaving
/// headroom above the 120-node flowchart (4285x3629) and 150-message sequence (1050x6395).
public enum DiagramLimits {
    public static let tile: CGFloat = 512
    public static let maxSide: CGFloat = 12_288
    public static let maxArea: CGFloat = 32_000_000
    public static let maxSVGBytes = 2_000_000

    public static func fits(_ size: CGSize) -> Bool {
        size.width.isFinite && size.height.isFinite
            && size.width > 0 && size.height > 0
            && size.width <= maxSide && size.height <= maxSide
            && size.width * size.height <= maxArea
    }

    public static func viewBox(_ svg: String) -> CGSize? {
        guard svg.utf8.count <= maxSVGBytes, let start = svg.range(of: "viewBox=\"") else { return nil }
        let numbers = svg[start.upperBound...].prefix { $0 != "\"" }.split(separator: " ").compactMap { Double($0) }
        guard numbers.count == 4, numbers[2].isFinite, numbers[3].isFinite, numbers[2] > 0, numbers[3] > 0 else { return nil }
        let size = CGSize(width: ceil(numbers[2]), height: ceil(numbers[3]))
        return fits(size) ? size : nil
    }

    public static func tiles(_ size: CGSize) -> [CGRect] {
        guard fits(size) else { return [] }
        var rects: [CGRect] = []
        for y in stride(from: 0, to: size.height, by: tile) {
            for x in stride(from: 0, to: size.width, by: tile) {
                rects.append(CGRect(x: x, y: y, width: min(tile, size.width - x), height: min(tile, size.height - y)))
            }
        }
        return rects
    }
}

/// On-disk cache of measured Mermaid diagram sizes under `<base>/OrZen Diagrams <edition>`.
/// Deletions are strictly scoped to direct child files matching this cache's `<32-hex>-<fontSize>`
/// naming inside non-symlink `OrZen Diagrams <edition>` folders directly under `base`, opened with
/// `O_DIRECTORY | O_NOFOLLOW` and removed via `unlinkat` (files) and `rmdir` (empty old folders).
public struct DiagramSizeCache: Sendable {
    public static let folderPrefix = "OrZen Diagrams "
    public let base: URL
    public let edition: String
    public let maxEntries: Int

    public static let defaultMaxEntries = 4_000

    public init(base: URL, edition: String, maxEntries: Int = defaultMaxEntries) {
        self.base = base.standardizedFileURL
        self.edition = edition
        self.maxEntries = max(0, maxEntries)
    }

    public var folder: URL? {
        guard Self.isEdition(edition) else { return nil }
        return base.appendingPathComponent("\(Self.folderPrefix)\(edition)", isDirectory: true)
    }

    public func file(_ id: String) -> URL? {
        guard let folder else { return nil }
        let name = id.replacingOccurrences(of: "|", with: "-")
        guard Self.isEntryName(name) else { return nil }
        return folder.appendingPathComponent(name, isDirectory: false)
    }

    /// Reads a cached size. Returns `.zero` for a known-unrenderable diagram, a valid size within
    /// `DiagramLimits`, or `nil` when missing or corrupted/out-of-bounds (removing an invalid file).
    public func read(_ id: String) -> CGSize? {
        guard let folder, Self.isRealDirectory(folder), let url = file(id),
              Self.isRegularOwnedFile(url),
              let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        let numbers = text.split(separator: " ").compactMap { Double($0) }
        if numbers.count == 2 {
            let size = CGSize(width: numbers[0], height: numbers[1])
            if size == .zero || DiagramLimits.fits(size) { return size }
        }
        // Discard any stale abnormal or malformed entry so it cannot poison future opens.
        Self.unlinkOwnedFile(named: url.lastPathComponent, in: folder)
        return nil
    }

    /// Persists `.zero` (unrenderable) or a valid size within `DiagramLimits`; refuses abnormal sizes.
    public func write(_ size: CGSize, id: String) {
        guard size == .zero || DiagramLimits.fits(size), let folder, let url = file(id) else { return }
        if Self.entryExists(folder) {
            guard Self.isRealDirectory(folder) else { return }
        } else {
            guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil,
                  Self.isRealDirectory(folder) else { return }
        }
        try? "\(size.width) \(size.height)".write(to: url, atomically: true, encoding: .utf8)
    }

    /// Removes old-edition `OrZen Diagrams <old>` folders (only their own cache files, then `rmdir`
    /// when empty) and trims the current edition folder to `maxEntries`.
    public func tidy() {
        guard Self.isEdition(edition) else { return }
        removeOldEditions()
        trim()
    }

    /// Trims only the current edition folder so it holds at most `maxEntries` cache files, evicting
    /// the oldest entries first (by access/modification time, typically write order on APFS).
    public func trim() {
        guard let folder, Self.isRealDirectory(folder) else { return }
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [
            .isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey,
            .contentAccessDateKey, .contentModificationDateKey
        ]
        guard let children = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys), options: []) else { return }
        var entries: [(name: String, used: Date)] = []
        for url in children {
            let name = url.lastPathComponent
            guard Self.isEntryName(name),
                  let values = try? url.resourceValues(forKeys: keys),
                  values.isSymbolicLink == false, values.isDirectory == false, values.isRegularFile == true else { continue }
            let used = values.contentAccessDate ?? values.contentModificationDate ?? .distantPast
            entries.append((name, used))
        }
        guard entries.count > maxEntries else { return }
        entries.sort { a, b in a.used != b.used ? a.used < b.used : a.name < b.name }
        Self.unlinkOwnedFiles(entries.prefix(entries.count - maxEntries).map(\.name), in: folder)
    }

    private func removeOldEditions() {
        guard Self.isRealDirectory(base) else { return }
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
        guard let children = try? fm.contentsOfDirectory(at: base, includingPropertiesForKeys: Array(keys), options: []) else { return }
        for entry in children {
            let name = entry.lastPathComponent
            guard name.hasPrefix(Self.folderPrefix) else { continue }
            let foundEdition = String(name.dropFirst(Self.folderPrefix.count))
            guard foundEdition != edition, Self.isEdition(foundEdition),
                  let values = try? entry.resourceValues(forKeys: keys),
                  values.isSymbolicLink == false, values.isDirectory == true else { continue }
            Self.clearOwnedFilesAndRemoveEmptyDir(entry)
        }
    }

    private static func clearOwnedFilesAndRemoveEmptyDir(_ dir: URL) {
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey]
        guard let children = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: Array(keys), options: []) else { return }
        let names = children.compactMap { child -> String? in
            let name = child.lastPathComponent
            guard isEntryName(name),
                  let values = try? child.resourceValues(forKeys: keys),
                  values.isSymbolicLink == false, values.isDirectory == false, values.isRegularFile == true else { return nil }
            return name
        }
        unlinkOwnedFiles(names, in: dir)
        // `rmdir` removes the directory only if it is completely empty (no foreign files or subfolders).
        _ = dir.withUnsafeFileSystemRepresentation { path in
            path.map { rmdir($0) } ?? -1
        }
    }

    private static func unlinkOwnedFile(named name: String, in dir: URL) {
        unlinkOwnedFiles([name], in: dir)
    }

    private static func unlinkOwnedFiles(_ names: [String], in dir: URL) {
        guard !names.isEmpty else { return }
        let dirFD: Int32 = dir.withUnsafeFileSystemRepresentation { path in
            guard let path else { return -1 }
            return open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        }
        guard dirFD >= 0 else { return }
        defer { close(dirFD) }
        for name in names where isEntryName(name) {
            var st = stat()
            let statOK = name.withCString { fstatat(dirFD, $0, &st, AT_SYMLINK_NOFOLLOW) == 0 }
            guard statOK, (st.st_mode & S_IFMT) == S_IFREG else { continue }
            _ = name.withCString { unlinkat(dirFD, $0, 0) }
        }
    }

    private static func entryExists(_ url: URL) -> Bool {
        var st = stat()
        return url.withUnsafeFileSystemRepresentation { path in
            path.map { lstat($0, &st) == 0 } ?? false
        }
    }

    private static func isRealDirectory(_ url: URL) -> Bool {
        var st = stat()
        let ok = url.withUnsafeFileSystemRepresentation { path in
            path.map { lstat($0, &st) == 0 } ?? false
        }
        return ok && (st.st_mode & S_IFMT) == S_IFDIR
    }

    private static func isRegularOwnedFile(_ url: URL) -> Bool {
        guard isEntryName(url.lastPathComponent) else { return false }
        var st = stat()
        let ok = url.withUnsafeFileSystemRepresentation { path in
            path.map { lstat($0, &st) == 0 } ?? false
        }
        return ok && (st.st_mode & S_IFMT) == S_IFREG
    }

    /// Edition suffix: non-empty ASCII `[A-Za-z0-9._-]`, never `.` or `..`.
    public static func isEdition(_ text: String) -> Bool {
        guard !text.isEmpty, text != ".", text != "..", !text.contains("..") else { return false }
        return text.utf8.allSatisfy { b in
            (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b == 46 || b == 45 || b == 95
        }
    }

    /// Cache entry filename: `<32 lowercase hex chars>-<positive finite font size>`.
    public static func isEntryName(_ name: String) -> Bool {
        let parts = name.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let hash = parts[0], sizePart = parts[1]
        guard hash.count == 32, hash.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }) else { return false }
        guard !sizePart.isEmpty, sizePart.first != ".", sizePart.last != "." else { return false }
        var dots = 0
        for b in sizePart.utf8 {
            if b == 46 { dots += 1; if dots > 1 { return false } }
            else if b < 48 || b > 57 { return false }
        }
        guard let fontSize = Double(sizePart), fontSize.isFinite, fontSize > 0 else { return false }
        return true
    }
}
