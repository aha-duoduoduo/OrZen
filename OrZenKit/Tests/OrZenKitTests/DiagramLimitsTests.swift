import CoreGraphics
import Foundation
import JavaScriptCore
import Testing
@testable import OrZenKit

struct DiagramLimitsTests {
    private static func mermaidContext() throws -> JSContext {
        let url = RepositorySources.root.appendingPathComponent("OrZenShared/Transcript/Mermaid/mermaid.min.js")
        let script = try String(contentsOf: url, encoding: .utf8)
        let context = try #require(JSContext())
        var error: String?
        context.exceptionHandler = { _, value in error = value?.toString() }
        let width: @convention(block) (String, Double, Double, Int) -> Double = { text, size, _, _ in
            Double(text.count) * max(size, 1) * 0.6
        }
        let metrics: @convention(block) (Double) -> [Double] = { size in
            [size * 0.8, size * 0.2]
        }
        context.setObject(width, forKeyedSubscript: "orzenWidth" as NSString)
        context.setObject(metrics, forKeyedSubscript: "orzenMetrics" as NSString)
        context.evaluateScript("globalThis.setTimeout = f => { Promise.resolve().then(f); return 0 }; globalThis.clearTimeout = () => {};")
        context.evaluateScript(script)
        context.evaluateScript("""
        (() => {
          const measurer = {
            id: 'test',
            width: (text, font, style) => orzenWidth(String(text), font.size || 14, 400, style | 0),
            metrics: font => { const m = orzenMetrics(font.size || 14); return { ascent: m[0], descent: m[1], lineHeight: m[0] + m[1] }; },
          };
          mermaid.initialize({ measurer, securityLevel: 'strict', startOnLoad: false });
          const types = mermaid.getRegisteredDiagramsMetadata().map(d => d.id).filter(id => id !== 'error' && id !== '---');
          mermaid.preload({ types, themes: ['default'] }).then(() => { globalThis.orzenReady = true; });
          globalThis.orzenDraw = text => {
            try { return mermaid.renderSync(text, { config: { theme: 'default', sequence: { wrap: true } } }).svg; }
            catch (e) { return null; }
          };
        })();
        """)
        #expect(error == nil)
        #expect(context.objectForKeyedSubscript("orzenReady")?.toBool() == true)
        return context
    }

    private static func render(_ source: String, in context: JSContext) -> String? {
        let result = context.objectForKeyedSubscript("orzenDraw")?.call(withArguments: [source])
        guard let result, result.isString, let svg = result.toString(), svg.hasPrefix("<svg") else { return nil }
        return svg
    }

    /// Prevents an AI-generated diagram with extreme dimensions (such as 65535x65535 in sankey,
    /// xychart or radar, or a runaway graph) from hanging the main thread, crashing the app, or
    /// sticking in the size cache so the conversation can no longer open.
    @Test func oversizedMermaidDiagramsAreRejected() throws {
        let context = try Self.mermaidContext()
        let oversized = [
            "sankey": "---\nconfig:\n  sankey:\n    width: 65535\n    height: 65535\n---\nsankey-beta\nA,B,10",
            "xychart": "---\nconfig:\n  xyChart:\n    width: 65535\n    height: 65535\n---\nxychart-beta\n  x-axis [a, b]\n  y-axis 0 --> 10\n  bar [3, 7]",
            "radar": "---\nconfig:\n  radar:\n    width: 65535\n    height: 65535\n---\nradar-beta\n  axis a, b, c\n  curve c1{1, 2, 3}",
            "packet": "packet-beta\n  0-65535: \"huge\"",
        ]
        for (kind, source) in oversized {
            let svg = try #require(Self.render(source, in: context), "Mermaid rendered \(kind)")
            #expect(DiagramLimits.viewBox(svg) == nil, "\(kind) must not pass size limits")
        }

        // Normal diagrams and existing large samples (120-node flowchart, 150-message sequence) still pass.
        let normal = try #require(Self.render("flowchart LR\n  A[Start] --> B[End]", in: context))
        let normalSize = try #require(DiagramLimits.viewBox(normal))
        #expect(normalSize.width > 0 && normalSize.height > 0)
        #expect(!DiagramLimits.tiles(normalSize).isEmpty)

        #expect(DiagramLimits.fits(CGSize(width: 4285, height: 3629)))
        #expect(DiagramLimits.fits(CGSize(width: 1050, height: 6395)))
        #expect(DiagramLimits.tiles(CGSize(width: 4285, height: 3629)).count == 72)

        // Direct callers of tiles(_:) with huge, over-area or non-finite sizes get no tiles.
        try #require(DiagramLimits.tiles(CGSize(width: 65_535, height: 65_535)).isEmpty)
        #expect(DiagramLimits.tiles(CGSize(width: 1_000_000, height: 100)).isEmpty)
        #expect(DiagramLimits.tiles(CGSize(width: 10_000, height: 10_000)).isEmpty)
        #expect(DiagramLimits.tiles(CGSize(width: CGFloat.infinity, height: 100)).isEmpty)
        #expect(DiagramLimits.tiles(CGSize(width: CGFloat.nan, height: 100)).isEmpty)
        #expect(DiagramLimits.viewBox("<svg viewBox=\"0 0 Infinity 100\"></svg>") == nil)
    }

    /// Ensures the size cache never persists or returns out-of-bounds dimensions, removes old
    /// edition folders safely, trims the current folder to its cap, and never touches unrelated
    /// files, sibling folders or symlink targets.
    @Test func sizeCacheRejectsAbnormalSizesAndTidiesSafely() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("orzen-diagram-cache-\(UUID().uuidString)", isDirectory: true)
        let outside = fm.temporaryDirectory.appendingPathComponent("orzen-diagram-outside-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? fm.removeItem(at: root)
            try? fm.removeItem(at: outside)
        }
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        try fm.createDirectory(at: outside, withIntermediateDirectories: true)
        let outsideFile = outside.appendingPathComponent("keep.txt")
        try "keep".write(to: outsideFile, atomically: true, encoding: .utf8)

        let cache = DiagramSizeCache(base: root, edition: "m13.0.0-6", maxEntries: 3)
        let folder = try #require(cache.folder)
        let id = String(repeating: "a", count: 32) + "|14.0"
        let idFile = try #require(cache.file(id))

        // Abnormal sizes are refused on write; a poisoned file already on disk is rejected and removed.
        cache.write(CGSize(width: 65_535, height: 65_535), id: id)
        #expect(!fm.fileExists(atPath: idFile.path))
        #expect(cache.read(id) == nil)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        try "65535.0 65535.0".write(to: idFile, atomically: true, encoding: .utf8)
        #expect(cache.read(id) == nil)
        #expect(!fm.fileExists(atPath: idFile.path))

        // Path-traversal IDs and invalid editions are refused.
        #expect(cache.file("../escape|14.0") == nil)
        #expect(DiagramSizeCache(base: root, edition: "../escape").folder == nil)

        // Zero (known unrenderable) and valid sizes round-trip.
        cache.write(.zero, id: id)
        #expect(cache.read(id) == .zero)
        // Set idFile's timestamps to oldest so trimming below is deterministic.
        try Self.setTimes(idFile, epoch: 1_699_000_000)

        // Populate current folder with 5 valid entries plus an unrelated file.
        let ids = (0..<5).map { String(format: "%032x|14.0", $0 + 1) }
        for (i, entryId) in ids.enumerated() {
            cache.write(CGSize(width: 400, height: 300), id: entryId)
            let url = try #require(cache.file(entryId))
            try Self.setTimes(url, epoch: 1_700_000_000 + i * 60)
        }
        let foreignInCurrent = folder.appendingPathComponent("notes.txt")
        try "keep".write(to: foreignInCurrent, atomically: true, encoding: .utf8)

        // Old edition folder with valid cache files -> fully removed.
        let oldEdition = root.appendingPathComponent("OrZen Diagrams m12.0.0-1", isDirectory: true)
        try fm.createDirectory(at: oldEdition, withIntermediateDirectories: true)
        try "300.0 200.0".write(to: oldEdition.appendingPathComponent(String(repeating: "b", count: 32) + "-14.0"), atomically: true, encoding: .utf8)

        // Old edition folder containing a foreign file -> cache file removed, foreign file and folder preserved.
        let oldMixed = root.appendingPathComponent("OrZen Diagrams m12.0.0-2", isDirectory: true)
        try fm.createDirectory(at: oldMixed, withIntermediateDirectories: true)
        let mixedCache = oldMixed.appendingPathComponent(String(repeating: "c", count: 32) + "-14.0")
        let mixedForeign = oldMixed.appendingPathComponent("do-not-delete.txt")
        try "300.0 200.0".write(to: mixedCache, atomically: true, encoding: .utf8)
        try "keep".write(to: mixedForeign, atomically: true, encoding: .utf8)

        // Symlink disguised as an old edition folder -> untouched, target untouched.
        let symlinkOld = root.appendingPathComponent("OrZen Diagrams m11.0.0-1")
        try fm.createSymbolicLink(at: symlinkOld, withDestinationURL: outside)

        // Symlink disguised as a cache file inside current folder -> untouched, target untouched.
        let symlinkEntry = folder.appendingPathComponent(String(repeating: "d", count: 32) + "-14.0")
        try fm.createSymbolicLink(at: symlinkEntry, withDestinationURL: outsideFile)

        // Subdirectory disguised with a valid cache entry name -> untouched.
        let dirEntry = folder.appendingPathComponent(String(repeating: "e", count: 32) + "-14.0", isDirectory: true)
        try fm.createDirectory(at: dirEntry, withIntermediateDirectories: true)

        // Sibling unrelated folder -> untouched.
        let sibling = root.appendingPathComponent("OrZen Media", isDirectory: true)
        try fm.createDirectory(at: sibling, withIntermediateDirectories: true)
        let siblingFile = sibling.appendingPathComponent("pic")
        try "pic".write(to: siblingFile, atomically: true, encoding: .utf8)

        cache.tidy()

        // Old clean edition is gone.
        #expect(!fm.fileExists(atPath: oldEdition.path))
        // Mixed old edition cleaned only its cache entry, kept foreign file.
        #expect(!fm.fileExists(atPath: mixedCache.path))
        #expect(fm.fileExists(atPath: mixedForeign.path))
        // Symlinks, disguised directory and outside target are untouched.
        #expect(fm.fileExists(atPath: outsideFile.path))
        #expect((try? fm.destinationOfSymbolicLink(atPath: symlinkOld.path)) != nil)
        #expect((try? fm.destinationOfSymbolicLink(atPath: symlinkEntry.path)) != nil)
        #expect(fm.fileExists(atPath: dirEntry.path))
        // Sibling folder untouched.
        #expect(fm.fileExists(atPath: siblingFile.path))
        // Foreign file in current folder untouched.
        #expect(fm.fileExists(atPath: foreignInCurrent.path))
        // Current folder trimmed to the 3 newest owned entries (ids[2], ids[3], ids[4]).
        #expect(!fm.fileExists(atPath: idFile.path))
        #expect(!fm.fileExists(atPath: try #require(cache.file(ids[0])).path))
        #expect(!fm.fileExists(atPath: try #require(cache.file(ids[1])).path))
        #expect(fm.fileExists(atPath: try #require(cache.file(ids[2])).path))
        #expect(fm.fileExists(atPath: try #require(cache.file(ids[3])).path))
        #expect(fm.fileExists(atPath: try #require(cache.file(ids[4])).path))

        // If the current edition folder itself is a symlink to an external directory, read/write/tidy
        // refuse to touch anything inside the target.
        let symlinkedCache = DiagramSizeCache(base: root, edition: "m13.0.0-sym", maxEntries: 0)
        let symlinkFolder = try #require(symlinkedCache.folder)
        let victimId = String(repeating: "f", count: 32) + "|14.0"
        let victimInOutside = outside.appendingPathComponent(String(repeating: "f", count: 32) + "-14.0")
        try "65535.0 65535.0".write(to: victimInOutside, atomically: true, encoding: .utf8)
        try fm.createSymbolicLink(at: symlinkFolder, withDestinationURL: outside)
        #expect(symlinkedCache.read(victimId) == nil)
        #expect(fm.fileExists(atPath: victimInOutside.path))
        symlinkedCache.write(CGSize(width: 200, height: 100), id: String(repeating: "9", count: 32) + "|14.0")
        #expect(!fm.fileExists(atPath: outside.appendingPathComponent(String(repeating: "9", count: 32) + "-14.0").path))
        symlinkedCache.tidy()
        #expect(fm.fileExists(atPath: victimInOutside.path))
        #expect(fm.fileExists(atPath: outsideFile.path))
    }

    private static func setTimes(_ url: URL, epoch: Int) throws {
        var times = [timespec(tv_sec: epoch, tv_nsec: 0), timespec(tv_sec: epoch, tv_nsec: 0)]
        let rc = url.withUnsafeFileSystemRepresentation { path in
            path.map { utimensat(AT_FDCWD, $0, &times, AT_SYMLINK_NOFOLLOW) } ?? -1
        }
        try #require(rc == 0)
    }
}
