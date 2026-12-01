#if os(macOS)
import AppKit
#else
import UIKit
#endif
import CryptoKit
import OrZenKit

/// The view a file's source is typed in, as each app makes it, and how it asks and tells about
/// the file over itself.
@MainActor
protocol SourceEditing: AnyObject {
    init(text: String, language: String?, wraps: Bool)
    var source: String { get set }
    /// A word is still being put together, its letters not yet what is meant.
    var isComposing: Bool { get }
    var onChange: (() -> Void)? { get set }
    var onSave: (() -> Void)? { get set }
    /// Whether what was typed goes over the file `name`, which something else changed meanwhile.
    func askKeepingMine(_ name: String, _ answer: @escaping @MainActor (Bool) -> Void)
    /// Why the file was not written.
    func tell(_ message: String)
}

/// A text file being changed where it is shown. What is typed goes to the file a moment later, through
/// the Host of the machine it is on, and when the editing ends. A file something else changed in
/// the meantime is not written over without asking.
@MainActor
final class FileEditing<Editor: SourceEditing> {
    /// More than this is not edited here.
    private static var limit: Int { 2 << 20 }
    let editor: Editor
    /// Writing has failed and the file does not say what the editor does.
    private(set) var isBehind = false { didSet { if isBehind != oldValue { onChange?() } } }
    var onChange: (() -> Void)?
    private let host: HostModel
    private let path: String
    private let conversationId: String?
    /// The file's name, as what asks about it says.
    var name: String { (path as NSString).lastPathComponent }
    private var saved: String
    /// What the file was when last read or written; nil writes over whatever it is.
    private var base: String?
    private var writing: Task<Void, Never>?
    private var pending: Task<Void, Never>?
    private var isAsking = false

    private init(text: String, data: Data, host: HostModel, path: String, conversationId: String?) {
        saved = text
        base = Self.hash(data)
        self.host = host
        self.path = path
        self.conversationId = conversationId
        editor = Editor(text: text, language: SourceText.language(of: path), wraps: SourceText.wraps(path))
        editor.onChange = { [weak self] in self?.typed() }
        editor.onSave = { [weak self] in Task { await self?.save() } }
    }

    /// The file as it is now, ready to change; says why when it cannot be.
    static func open(_ path: String, on host: HostModel, in conversationId: String?) async throws -> FileEditing {
        let (text, data) = try await read(path, on: host, in: conversationId)
        return FileEditing(text: text, data: data, host: host, path: path, conversationId: conversationId)
    }

    private static func read(_ path: String, on host: HostModel, in conversationId: String?) async throws -> (String, Data) {
        let data = try await host.file(path, in: conversationId)
        guard data.count <= limit else { throw EditingError(message: String(localized: "文件太大，不能在这里编辑")) }
        guard !data.prefix(8_000).contains(0), let text = String(data: data, encoding: .utf8) else {
            throw EditingError(message: String(localized: "这个文件不是 UTF-8 文本，不能在这里编辑"))
        }
        return (text, data)
    }

    private static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func typed() {
        pending?.cancel()
        pending = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            // Not while a word is still being put together: its letters are not what is meant.
            while self?.editor.isComposing == true, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await self?.save()
        }
    }

    /// Brings the file up to the editor, one write at a time. False when it could not be: a window
    /// has said why, unless `quietly`, and the editor still has the text.
    @discardableResult
    func save(quietly: Bool = false) async -> Bool {
        pending?.cancel()
        while let writing { await writing.value }
        guard !isAsking else { return false }
        let text = editor.source
        guard text != saved else {
            isBehind = false
            return true
        }
        var failure: Error?
        let data = Data(text.utf8)
        let task = Task {
            do {
                try await host.write(path, data: data, base: base, in: conversationId)
                saved = text
                base = Self.hash(data)
            } catch {
                failure = error
            }
        }
        writing = task
        await task.value
        writing = nil
        guard let failure else {
            isBehind = false
            return editor.source == saved ? true : await save(quietly: quietly)
        }
        isBehind = true
        if quietly { return false }
        if (failure as? HostErrorBody)?.code == "conflict" { askAboutConflict() } else { editor.tell(failure.localizedDescription) }
        return false
    }

    /// Ending the editing where nothing can ask any more: the card is gone.
    func saveLast(_ report: @escaping (String) -> Void) {
        Task { [self] in
            if await save(quietly: true) { return }
            report(String(localized: "\((path as NSString).lastPathComponent) 没有保存：文件已被改动或无法写入").spacedName)
        }
    }

    private func askAboutConflict() {
        guard !isAsking else { return }
        isAsking = true
        editor.askKeepingMine(name) { [weak self] keepsMine in
            guard let self else { return }
            self.isAsking = false
            if keepsMine {
                self.base = nil
                Task { await self.save() }
            } else {
                Task { await self.reload() }
            }
        }
    }

    private func reload() async {
        do {
            let (text, data) = try await Self.read(path, on: host, in: conversationId)
            saved = text
            base = Self.hash(data)
            editor.source = text
            isBehind = false
        } catch {
            editor.tell(error.localizedDescription)
        }
    }
}

struct EditingError: LocalizedError {
    var message: String
    var errorDescription: String? { message }
}

/// A file's source as it is typed in: code in its language's colors, the rest plain.
enum SourceText {
    /// Past this, colors stay as they were read: setting them again on each change would be felt.
    private static let recolorLimit = 200_000

    /// What colors it, for a file with a language of its own.
    static func language(of path: String) -> String? {
        wraps(path) ? nil : (path as NSString).pathExtension.lowercased()
    }

    /// Prose reads wrapped; code keeps its lines, where there is room to.
    static func wraps(_ path: String) -> Bool {
        ["md", "markdown", "txt"].contains((path as NSString).pathExtension.lowercased())
    }

    static func attributes(wraps: Bool) -> [NSAttributedString.Key: Any] {
        TextStyles.attributes(font: Theme.mono, color: Theme.t1, line: Theme.codeLine,
                              paragraph: TextStyles.paragraph(line: Theme.codeLine, wrap: wraps ? .byWordWrapping : .byClipping))
    }

    static func styled(_ text: String, language: String?, wraps: Bool) -> NSAttributedString {
        let result = NSMutableAttributedString(string: text, attributes: attributes(wraps: wraps))
        if language != nil { CodeHighlighter.color(result, language: language) }
        return result
    }

    /// Colors what was typed, leaving the text and the caret alone.
    static func recolor(_ storage: NSTextStorage, language: String?, wraps: Bool) {
        guard language != nil, storage.length <= recolorLimit else { return }
        let colored = styled(storage.string, language: language, wraps: wraps)
        storage.beginEditing()
        colored.enumerateAttributes(in: NSRange(location: 0, length: colored.length)) { attributes, range, _ in
            storage.setAttributes(attributes, range: range)
        }
        storage.endEditing()
    }
}
