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
        let beforePosition = target.map { $0.0.open($0.1).lastStoredPosition } ?? 0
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
            let delivered = sent || local.flatMap { shown?.recordOf[$0] } != nil
                || target.map { $0.0.open($0.1).hasRecordedUser(text: message, attachmentIds: files, after: beforePosition) } == true
            if !delivered { land?(nil) }
            // Not sent, the words left in the field are a draft again; already recorded on the
            // Host despite a failed reply, make sure the field empties even if the flight did not finish.
            if delivered, !sent { emptyField() } else if !delivered, self.flying == fieldText { self.flying = nil }
            if !delivered, let local { shown?.dropSending(local) }
            if delivered, let key = written.key { self.returnedSends[key] = nil }
            // Words still in the field (the flight's message never showed) stay as they are.
            if !delivered, let key = written.key {
                let stay = self.field.text == fieldText && key == self.draftKey
                let prepended = self.giveBack(stay ? "" : written.text, written.attachments, to: key)
                if target != nil, !(key == self.draftKey && self.editBanner.target != nil) {
                    self.returnedSends[key] = ReturnedSend(
                        sentMessage: message, sentAttachmentIds: files, beforePosition: beforePosition,
                        returnedText: written.text, prependedPrefix: stay ? nil : prepended,
                        attachmentIds: files, pasted: written.attachments.compactMap(\.pasted)
                    )
                }
            }
            self.sending = false
            self.updateSend()
        }
    }

    /// A message that did not go comes back to where it was written, ahead of anything typed
    /// there since, its files with it. Returns the prefix prepended ahead of later words, if any.
    @discardableResult
    func giveBack(_ text: String, _ files: [PendingAttachment], to key: String) -> String? {
        func joined(_ later: String) -> (text: String, prefix: String?) {
            if text.isEmpty { return (later, nil) }
            if later.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return (text, nil) }
            return (text + "\n\n" + later, text + "\n\n")
        }
        guard key == draftKey else {
            let result = joined(drafts[key] ?? DraftStore.shared.draft(key)?.text ?? "")
            drafts[key] = result.text
            draftAttachments[key] = files + (draftAttachments[key] ?? [])
            DraftStore.shared.set(key, text: drafts[key] ?? text, attachments: (draftAttachments[key] ?? []).compactMap(\.ref),
                                  pasted: (draftAttachments[key] ?? []).compactMap(\.pasted), on: host)
            return result.prefix
        }
        if editBanner.target != nil { takenBack.append((text, files)) }
        let later = field.text
        let result = joined(later)
        field.text = result.text
        if let prefix = result.prefix {
            voice?.prepended((prefix as NSString).length, in: key)
        }
        attachments = files + attachments
        tray.show(attachments)
        keepDraft()
        updateSend()
        needsLayout = true
        reportHeight()
        return result.prefix
    }

    /// Drops a returned send from the composer once the Host has recorded that message (for
    /// example after reconnecting from an in-flight drop).
    func reconcileReturnedSend() {
        guard let model else { return }
        _ = model.otherRevision
        guard let key = draftKey, let returned = returnedSends[key] else { return }
        guard model.hasRecordedUser(text: returned.sentMessage, attachmentIds: returned.sentAttachmentIds, after: returned.beforePosition) else { return }
        returnedSends[key] = nil
        withdrawReturned(returned, for: key)
    }

    /// After retrying a failed turn succeeds, removes any untouched copy of that message left in
    /// the composer or kept draft.
    func clearRetried(_ target: MessageTarget) {
        let key = target.conversationId
        let entry: ReturnedSend
        if let returned = returnedSends[key], returned.matches(retried: target) {
            returnedSends[key] = nil
            entry = returned
        } else {
            entry = ReturnedSend.exact(for: target)
        }
        withdrawReturned(entry, for: key)
    }

    private func withdrawReturned(_ returned: ReturnedSend, for key: String) {
        guard key == draftKey, editBanner.target == nil else {
            let current = drafts[key] ?? DraftStore.shared.draft(key)?.text ?? ""
            guard let remaining = returned.stripText(from: current) else { return }
            drafts[key] = remaining
            if var list = draftAttachments[key] {
                returned.removeAttachments(from: &list, idOf: { $0.ref?.id }, pastedOf: \.pasted)
                draftAttachments[key] = list
                DraftStore.shared.set(key, text: remaining, attachments: list.compactMap(\.ref), pasted: list.compactMap(\.pasted), on: host)
            } else if let saved = DraftStore.shared.draft(key) {
                var refs = saved.attachments
                var pasted = saved.pasted ?? []
                returned.removeAttachments(from: &refs, idOf: \.id)
                for text in returned.pasted { if let index = pasted.firstIndex(of: text) { pasted.remove(at: index) } }
                DraftStore.shared.set(key, text: remaining, attachments: refs, pasted: pasted, on: host)
            }
            return
        }
        guard let remaining = returned.stripText(from: field.text) else { return }
        let before = field.text
        field.text = remaining
        let removedFiles = returned.removeAttachments(from: &attachments, idOf: { $0.ref?.id }, pastedOf: \.pasted)
        guard remaining != before || removedFiles else { return }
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
        func putBack(_ messages: [(text: String, files: [PendingAttachment])], for target: MessageTarget) {
            guard !messages.isEmpty else { return }
            for message in messages {
                DraftStore.shared.putAhead(target.conversationId, text: message.text, attachments: message.files.compactMap(\.ref),
                                           pasted: message.files.compactMap(\.pasted), on: app.host(target.host))
            }
            (drafts[target.conversationId], draftAttachments[target.conversationId]) = (nil, nil)
        }
        if let left = editLeft, app.editing != left.target {
            putBack(left.takenBack, for: left.target)
            editLeft = nil
        }
        if let shown = editBanner.target, target != shown {
            putBack(takenBack, for: shown)
            takenBack = []
        }
        if let target, editBanner.target != target {
            editBanner.target = target
            let back = unsent?.target == target ? unsent : nil
            let left = editLeft?.target == target ? editLeft : nil
            (unsent, editLeft) = (nil, nil)
            field.text = back?.text ?? left?.text ?? target.text
            attachments = back?.files ?? left?.files ?? app.host(target.host).map { tiles(target.attachments, host: $0) } ?? []
            takenBack = back?.takenBack ?? left?.takenBack ?? []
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
                (drafts[draftKey], draftAttachments[draftKey]) = (nil, nil)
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
