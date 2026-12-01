import Foundation
import Testing
@testable import OrZenKit

struct HostMethodsTests {
    @Test func anOlderHostLacksMethodsOfGroupsItHas() {
        let offered = ["conversation.open", "conversation.watch", "files.folders", "files.read", "message.send"]
        let missing = HostMethods.missing(from: offered)
        #expect(missing.contains("files.search"), "files 扩展在，却没有 files.search：Host 较旧")
        #expect(missing.contains("conversation.fork"))
        #expect(!missing.contains("usage.summary"), "没有任何 usage 方法：扩展没有启用，不算较旧")
        #expect(!missing.contains("message.send"))
    }

    /// Every method the apps call is in the list, so a Host without it is caught. A call names its
    /// method whole where it is made, as a settings page's `change("prompts.setRules", …)` does, so
    /// this finds it.
    @Test func theListHasEveryMethodTheAppCalls() throws {
        let root = RepositorySources.root
        let pattern = try NSRegularExpression(pattern: #"(?:request|send|call|change)\("([a-z-]+\.[a-zA-Z.]+)""#)
        var called = Set<String>()
        for folder in RepositorySources.appFolders {
            let files = FileManager.default.enumerator(at: root.appendingPathComponent(folder), includingPropertiesForKeys: nil)
            while let file = files?.nextObject() as? URL {
                guard file.pathExtension == "swift", let text = try? String(contentsOf: file, encoding: .utf8) else { continue }
                for match in pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                    if let range = Range(match.range(at: 1), in: text) { called.insert(String(text[range])) }
                }
            }
        }
        #expect(!called.isEmpty)
        let listed = HostMethods.used
        #expect(called.subtracting(listed).isEmpty, "不在列表里：\(called.subtracting(listed).sorted())")
    }
}
