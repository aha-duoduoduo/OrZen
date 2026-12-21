import AppKit
import OrZenKit

extension ComposerView {
    func insertAtCaret(_ text: String) {
        field.insertAtCaret(text)
        field.focus()
    }

    func chooseFiles() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = takesFolders
        panel.allowsMultipleSelection = true
        panel.prompt = String(localized: "添加")
        guard let window else { return }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK else { return }
            self?.attach(urls: panel.urls, image: nil)
        }
    }

    var takesFolders: Bool { host?.id == LocalHost.key }

    var folderMentions: String {
        attachments.compactMap(\.folder).map { path in
            let named = path + "/"
            return named.contains(where: \.isWhitespace) ? "@\"\(named)\"" : "@\(named)"
        }.joined(separator: " ")
    }

    @discardableResult
    func attach(urls: [URL], image: NSImage?) -> Bool {
        var added: [PendingAttachment] = []
        for url in urls {
            if (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                guard takesFolders else { continue }
                added.append(.folder(url))
                continue
            }
            let (name, type) = PendingAttachment.describe(url)
            let attachment = PendingAttachment(name: name, type: type, preview: type.hasPrefix("image/") ? NSImage(contentsOf: url) : nil)
            added.append(attachment)
            if attachment.isVideo {
                Task { [weak self] in
                    await attachment.readVideo(url)
                    guard let self else { return }
                    self.tray.show(self.attachments)
                }
            }
            upload(attachment, file: url)
        }
        if let image, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
            let stamp = Date().formatted(.dateTime.hour().minute().second()).replacingOccurrences(of: ":", with: ".")
            let attachment = PendingAttachment(name: String(localized: "图片 \(stamp).png"), type: "image/png", preview: image)
            added.append(attachment)
            upload(attachment, data: png)
        }
        guard !added.isEmpty else { return false }
        attachments += added
        tray.show(attachments)
        updateSend()
        needsLayout = true
        reportHeight()
        return true
    }

    func attach(pasted text: String) -> Bool {
        attachments.append(.pasted(text))
        tray.show(attachments)
        updateSend()
        needsLayout = true
        reportHeight()
        keepDraft()
        return true
    }

    func openPasted(at index: Int) {
        guard attachments.indices.contains(index) else { return }
        if let folder = attachments[index].folder {
            return NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: folder)])
        }
        guard let text = attachments[index].pasted else { return showFile(at: index) }
        attachments.remove(at: index)
        tray.show(attachments)
        let end = NSRange(location: (field.text as NSString).length, length: 0)
        field.replace(end, with: (field.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : "\n\n") + text)
        field.focus()
        textChanged()
    }

    private func showFile(at index: Int) {
        guard let host else { return }
        tray.showFile(at: index, of: { [weak self] in self?.attachments ?? [] }, context: MediaContext(host: host, conversationId: conversation?.id)) { [weak self] at in
            self?.removeAttachment(at: at)
        }
    }

    /// A file read from where it is as it goes up, so a long video is never held whole.
    private func upload(_ attachment: PendingAttachment, file: URL) {
        let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
        guard let size else { return finish(attachment, .failed(String(localized: "读不到这个文件"))) }
        guard size <= PendingAttachment.maxBytes else { return finish(attachment, .failed(String(localized: "文件超过 1 GB"))) }
        upload(attachment) { host, conversationId in
            try await host.upload(file: file, name: attachment.name, type: attachment.type, conversationId: conversationId)
        }
    }

    private func upload(_ attachment: PendingAttachment, data: Data) {
        upload(attachment) { host, conversationId in
            try await host.upload(data, name: attachment.name, type: attachment.type, conversationId: conversationId)
        }
    }

    private func upload(_ attachment: PendingAttachment, _ send: @escaping (HostModel, String?) async throws -> AttachmentRef) {
        guard let host else { return finish(attachment, .failed(String(localized: "没有连接到这台主机"))) }
        let conversationId = conversation?.id
        Task { [weak self] in
            let state: PendingAttachment.State
            do { state = .ready(try await send(host, conversationId)) } catch { state = .failed(error.localizedDescription) }
            self?.finish(attachment, state)
        }
    }

    private func finish(_ attachment: PendingAttachment, _ state: PendingAttachment.State) {
        attachment.state = state
        tray.show(attachments)
        updateSend()
        keepDraft()
    }

    func removeAttachment(at index: Int) {
        guard attachments.indices.contains(index) else { return }
        attachments.remove(at: index)
        tray.show(attachments)
        updateSend()
        needsLayout = true
        reportHeight()
        keepDraft()
    }
}
