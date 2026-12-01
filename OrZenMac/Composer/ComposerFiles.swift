import AppKit
import OrZenKit

/// What goes with a message besides its text: files and pictures from this Mac, uploaded as soon
/// as they are added, folders named by their paths, long pastes; and opening one again.
extension ComposerView {
    /// `text` where the caret is in the field, as if typed.
    func insertAtCaret(_ text: String) {
        field.insertAtCaret(text)
        field.focus()
    }

    /// Files, and on this Mac's own conversations folders too.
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

    /// A folder is named by its path, which only this Mac's agents can read.
    var takesFolders: Bool { host?.id == LocalHost.key }

    /// The folders as the message names them, quoted when they have spaces, as Claude Code writes them.
    var folderMentions: String {
        attachments.compactMap(\.folder).map { path in
            let named = path + "/"
            return named.contains(where: \.isWhitespace) ? "@\"\(named)\"" : "@\(named)"
        }.joined(separator: " ")
    }

    /// Adds files from this Mac, or a picture that was copied; each starts uploading at once.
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

    /// A long paste as a tile: the field stays short enough to write around it, and the text
    /// goes with the message as its own paragraph.
    func attach(pasted text: String) -> Bool {
        attachments.append(.pasted(text))
        tray.show(attachments)
        updateSend()
        needsLayout = true
        reportHeight()
        keepDraft()
        return true
    }

    /// A pasted tile back into the field, after what is typed, where sending would have put it;
    /// a folder in Finder; anything else in the viewer.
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

    /// What waits to be sent, in the viewer, where one can also be taken out.
    private func showFile(at index: Int) {
        guard let host, let controller = window?.windowController as? MainWindowController else { return }
        var items: [MediaItem] = []
        var owners: [String: PendingAttachment] = [:]
        var start = 0
        for (at, attachment) in attachments.enumerated() {
            let item: MediaItem
            if let ref = attachment.ref {
                item = MediaItem(ref, host: host.id)
            } else if let preview = attachment.preview, !attachment.isVideo {
                item = MediaItem(pending: preview, id: "\(at)-\(attachment.name)", name: attachment.name)
            } else {
                continue
            }
            guard item.kind == .image || item.kind == .video || item.kind == .pdf else {
                if at == index { return MediaContext(host: host, conversationId: conversation?.id).openOutside(item) }
                continue
            }
            if at == index { start = items.count }
            items.append(item)
            owners[item.id] = attachment
        }
        guard !items.isEmpty else { return }
        let gallery = MediaGallery(items: items, start: start) { [weak self] item in
            guard let self, let owner = owners[item.id], let at = self.attachments.firstIndex(where: { $0 === owner }) else { return }
            self.removeAttachment(at: at)
        }
        let context = MediaContext(host: host, conversationId: conversation?.id)
        controller.showMedia(gallery, context: context) { [weak self] shown in
            guard let self, let owner = owners[shown.id], let at = self.attachments.firstIndex(where: { $0 === owner }),
                  let frame = self.tray.tileFrame(at: at) else { return nil }
            return self.tray.convert(frame, to: nil)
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
