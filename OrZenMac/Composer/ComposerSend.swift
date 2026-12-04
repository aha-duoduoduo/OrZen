import AppKit
import OrZenKit

/// Sending from the composer (`MessageRoute`, shared with the phone): a reply to the request
/// waiting, the edited message in place of its turn, a message into the conversation or the start
/// of a new one; the queue's messages steered in or taken back; and editing one of your messages.
extension ComposerView {
    /// A kept draft's files and pastes, as tiles in the tray.
    func tiles(_ saved: DraftStore.Draft?) -> [PendingAttachment] {
        (host.map { tiles(saved?.attachments ?? [], host: $0) } ?? []) + (saved?.pasted ?? []).map(PendingAttachment.pasted)
    }

    /// Files already on the Host, as tiles in the tray, ready to send again.
    func tiles(_ refs: [AttachmentRef], host: HostModel) -> [PendingAttachment] {
        let store = ImageStore.shared
        return refs.map { ref in
            let key = ImageStore.attachmentKey(host: host.id, id: ref.id)
            let tile = PendingAttachment(name: ref.name, type: ref.mimeType, preview: store.image(key))
            tile.state = .ready(ref)
            // A picture not shown on this Mac yet: its thumbnail follows once it is fetched.
            if ref.isImage, tile.preview == nil {
                store.request(key, fetch: { [weak host] in try await host?.attachment(ref.id) ?? Data() }) { [weak self, weak tile] in
                    guard let self, let tile, let image = store.image(key) else { return }
                    tile.preview = image
                    self.tray.show(self.attachments)
                }
            }
            return tile
        }
    }

    /// Into the running turn now: off the queue, sent as a message that joins it, its files with it.
    /// It goes to the conversation it waited in, whichever opens meanwhile; should it not get
    /// there, it is that conversation's draft.
    func steer(_ entry: QueueTray.Entry) {
        guard let host, let id = conversation?.id, let key = draftKey else { return }
        Task {
            do { try await host.removeQueued(entry.id) } catch { return }
            guard await !app.send(text: entry.text, attachments: entry.attachments.map(\.id), to: (host, id)) else { return }
            giveBack(entry.text, tiles(entry.attachments, host: host), to: key)
        }
    }

    /// Back into its conversation's draft once it is off the queue: a message that started
    /// meanwhile is running, and taken back too it would be there twice.
    func takeBack(_ entry: QueueTray.Entry) {
        guard let host, let key = draftKey else { return }
        Task {
            do { try await host.removeQueued(entry.id) } catch { return }
            giveBack(entry.text, tiles(entry.attachments, host: host), to: key)
            if key == draftKey { field.focus() }
        }
    }

    func pressSend() {
        if stops && send.title == nil { app.interrupt() } else { submit() }
    }

    /// `queue`, while a turn runs: the message waits for it to end instead of joining it. While a
    /// question is asked and something is chosen or written, it goes on to the next or answers.
    func submit(queue: Bool = false) {
        if answersRequest, let questions = asking?.questions, questions.canGoOn(writing: field.text) { return questions.goOn() }
        // What was typed, then what was pasted as tiles, each its own paragraph.
        let typed = QuoteDraft.message(quotes, text: field.text)
        let message = ([typed] + attachments.compactMap(\.pasted) + [folderMentions])
            .filter { !$0.isEmpty }.joined(separator: "\n\n")
        guard hasContent, !sending, !attachments.contains(where: \.holdsSending) else { return }
        let files = attachments.compactMap(\.ref?.id)
        switch MessageRoute(editing: editBanner.target, text: message, files: files, waiting: model?.pendingRequest) {
        case .reply(let request):
            // Should the words not get there, they are back where they were written, and so is the request.
            let written = (key: draftKey, text: typed, pasted: attachments.filter { $0.pasted != nil })
            onSend?()
            hideSuggestions()
            field.text = ""
            attachments.removeAll { $0.pasted != nil }
            tray.show(attachments)
            clearQuotes()
            if let draftKey { drafts[draftKey] = nil }
            keepDraft()
            needsLayout = true
            reportHeight()
            Task {
                let sent = await ComposerAsk.reply(message, to: request, asked: ask, host: host, app: app)
                if !sent, let key = written.key { giveBack(written.text, written.pasted, to: key) }
            }
            return
        case .startOver(let target):
            // Once it goes to the Host, asked about files first or not, the banner goes and the
            // draft from before the edit is back. Should the Host not manage it, the edit comes
            // back as it was written, to send again or cancel; backed out, it never went.
            guard let host = app.host(target.host) else { return }
            var edited: (text: String, files: [PendingAttachment], takenBack: [(text: String, files: [PendingAttachment])])?
            sending = true
            updateSend()
            MessageMenu.startOver(app: app, host: host, target: target, text: message, attachments: files, in: window, going: { [weak self] in
                guard let self, app.editing == target else { return }
                edited = (field.text, attachments, takenBack)
                takenBack = []
                app.editing = nil
                onSend?()
            }, went: { [weak self] went in
                guard let self else { return }
                sending = false
                updateSend()
                guard !went, let edited, app.editing == nil else { return }
                unsent = (target, edited.text, edited.files, edited.takenBack)
                app.editing = target
            })
            return
        case .send:
            break
        }
        // Where it goes is settled now: what opens next while it travels does not move it.
        let isNew = self.isNew
        let draft = app.draft
        let target = app.current.map { ($0.host, $0.id) }
        let written = (key: draftKey, text: typed, attachments: attachments)
        // Into a conversation at rest, it shows there at once, the words flying in from here; into
        // a new one, once the Host has made it and it opens. One that joins a running turn, or waits
        // for it, shows where the Host puts it; one starting a conversation in the background
        // (⌘↩ on the new page) does not fly.
        let shown = !isNew && !queue && !running ? model : nil
        // Flying, the field keeps the words under them until the message shows: emptied at once,
        // its placeholder showed through them while a new conversation was being made.
        let fieldText = field.text
        let emptyField = { [weak self] in
            guard let self, self.flying == fieldText else { return }
            self.flying = nil
            guard self.field.text == fieldText else { return }
            self.field.text = ""
            self.keepDraft()
            self.needsLayout = true
            self.reportHeight()
        }
        let land = shown != nil || (isNew && !queue) ? field.picture().flatMap { onFly?($0.image, $0.frame, emptyField) } : nil
        let refs = written.attachments.compactMap(\.ref)
        onSend?()
        hideSuggestions()
        if land == nil { field.text = "" } else { flying = fieldText }
        attachments = []
        tray.show([])
        clearQuotes()
        if let draftKey { drafts[draftKey] = nil; draftAttachments[draftKey] = nil }
        keepDraft()
        sending = true
        updateSend()
        needsLayout = true
        reportHeight()
        let local = shown?.showSending(message, attachments: refs)
        if let local { land?(local) }
        Task { [weak self] in
            guard let self else { return }
            // A new conversation shows the message as soon as the Host has made it, before it opens.
            let sent = isNew ? await self.app.start(text: message, attachments: files, open: !queue, draft: draft) { host, id in
                    land?(host.open(id).showSending(message, attachments: refs))
                }
                : await self.app.send(text: message, attachments: files, queue: queue, to: target)
            if !sent { land?(nil) }
            // Not sent, the words left in the field are a draft again.
            if !sent, self.flying == fieldText { self.flying = nil }
            if !sent, let local { shown?.dropSending(local) }
            // Words still in the field (the flight's message never showed) stay as they are.
            if !sent, let key = written.key {
                self.giveBack(self.field.text == fieldText && key == self.draftKey ? "" : written.text, written.attachments, to: key)
            }
            self.sending = false
            self.updateSend()
        }
    }

    /// A message that did not go comes back to where it was written, ahead of anything typed
    /// there since, its files with it.
    func giveBack(_ text: String, _ files: [PendingAttachment], to key: String) {
        func joined(_ later: String) -> String {
            if text.isEmpty { return later }
            return later.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : text + "\n\n" + later
        }
        guard key == draftKey else {
            drafts[key] = joined(drafts[key] ?? DraftStore.shared.draft(key)?.text ?? "")
            draftAttachments[key] = files + (draftAttachments[key] ?? [])
            DraftStore.shared.set(key, text: drafts[key] ?? text, attachments: (draftAttachments[key] ?? []).compactMap(\.ref),
                                  pasted: (draftAttachments[key] ?? []).compactMap(\.pasted), on: host)
            return
        }
        if editBanner.target != nil { takenBack.append((text, files)) }
        field.text = joined(field.text)
        attachments = files + attachments
        tray.show(attachments)
        keepDraft()
        updateSend()
        needsLayout = true
        reportHeight()
    }

    // MARK: Editing a message

    /// While one of this conversation's messages is being edited: its text and files in the
    /// composer, and a line saying that sending goes back to that turn.
    func followEditing(_ conversationId: String?) {
        let target = app.editing.flatMap { $0.conversationId == conversationId ? $0 : nil }
        if let shown = editBanner.target, target != shown {
            for message in takenBack {
                DraftStore.shared.putAhead(shown.conversationId, text: message.text, attachments: message.files.compactMap(\.ref),
                                           pasted: message.files.compactMap(\.pasted), on: app.host(shown.host))
            }
            takenBack = []
        }
        if let target, editBanner.target != target {
            editBanner.target = target
            let back = unsent?.target == target ? unsent : nil
            unsent = nil
            field.text = back?.text ?? target.text
            attachments = back?.files ?? app.host(target.host).map { tiles(target.attachments, host: $0) } ?? []
            takenBack = back?.takenBack ?? []
            tray.show(attachments)
            editBanner.isHidden = false
            textChanged()
            DispatchQueue.main.async { [weak self] in self?.field.focus() }
        } else if target == nil, let shown = editBanner.target {
            editBanner.target = nil
            editBanner.isHidden = true
            // Cancelled or sent here: the edited text goes, the draft from before the edit is back.
            // Another conversation keeps its own draft.
            if shown.conversationId == conversationId, let draftKey {
                let saved = DraftStore.shared.reopen(draftKey, on: host)
                field.text = saved?.text ?? ""
                attachments = tiles(saved)
                tray.show(attachments)
            }
            textChanged()
        }
    }

    /// Sent: the quotes went with the message.
    func clearQuotes() {
        quotes = []
        quoteTray.show([], width: bounds.width - 16)
        if let draftKey { draftQuotes[draftKey] = nil }
    }
}
