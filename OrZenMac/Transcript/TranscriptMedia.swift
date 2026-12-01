import AppKit
import OrZenKit

/// What a transcript does with media: the rows that show it (what they show is
/// `TranscriptRowMedia`, shared with the phone), and opening the viewer from them.
extension TranscriptController {
    func mediaCell(_ refs: [MediaRef], _ tableView: NSTableView, gap: CGFloat) -> TranscriptCell {
        let layout = MediaMetrics.layout(refs, column: columnWidth, scope: imageScope)
        guard let first = refs.first else { return reuse(ImageCell.self, tableView) }
        let cell: TranscriptCell
        switch first.kind {
        case .image:
            let images = reuse(ImageCell.self, tableView)
            images.configure(pictures(refs, frames: layout.frames))
            images.onOpen = { [weak self] index in self?.picked(index, of: refs) { self?.openMedia($0) } }
            images.onMenu = { [weak self] index in
                guard let self, refs.indices.contains(index) else { return nil }
                return self.mediaMenu(MediaItem(refs[index], scope: self.imageScope))
            }
            cell = images
        case .video:
            let item = MediaItem(first, scope: imageScope)
            let video = reuse(VideoCell.self, tableView)
            requestPoster(item, web: first.isWeb)
            video.configure(item, context: mediaContext, poster: ImageStore.shared.image(item.posterKey),
                            seconds: ImageStore.shared.note(item.posterKey), size: layout.frames[0].size)
            video.onExpand = { [weak self] in self?.openMedia(item) }
            video.onMenu = { [weak self] in self?.mediaMenu(item) }
            cell = video
        case .audio:
            let audio = reuse(AudioCell.self, tableView)
            audio.configure(MediaItem(first, scope: imageScope), context: mediaContext, size: layout.frames[0].size)
            cell = audio
        case .pdf, .page, .file:
            let item = MediaItem(first, scope: imageScope)
            let file = reuse(FileCell.self, tableView)
            if item.kind == .pdf { requestPoster(item, web: first.isWeb) }
            file.configure(item, thumbnail: ImageStore.shared.image(item.posterKey), detail: fileDetail(item, attachment: first.attachment), size: layout.frames[0].size)
            file.onOpen = { [weak self] in self?.openMedia(item) }
            file.onMenu = { [weak self] in self?.mediaMenu(item) }
            cell = file
        }
        cell.place(gap: gap, width: columnWidth)
        return cell
    }

    /// The picture of a step: what it read or made, or what its tool handed back.
    func stepImageCell(_ detail: StepDetail, _ tableView: NSTableView, gap: CGFloat) -> TranscriptCell {
        let cell = reuse(ImageCell.self, tableView)
        let (item, shown) = stepPicture(detail)
        cell.configure([shown], indent: DetailMetrics.indent(detail))
        cell.onOpen = { [weak self] _ in self?.openMedia(item) }
        cell.onMenu = { [weak self] _ in self?.mediaMenu(item) }
        cell.place(gap: gap, width: columnWidth)
        return cell
    }

    /// The sound of a step, as its tool handed it back.
    func stepAudioCell(_ detail: StepDetail, _ tableView: NSTableView, gap: CGFloat) -> TranscriptCell {
        let cell = reuse(AudioCell.self, tableView)
        cell.configure(MediaItem(detail, scope: imageScope), context: mediaContext, size: stepSoundSize(detail), indent: DetailMetrics.indent(detail))
        cell.place(gap: gap, width: columnWidth)
        return cell
    }

    // MARK: Opening

    /// In the viewer what it shows; a page or Markdown on a card; any other file where the system
    /// opens it.
    func openMedia(_ item: MediaItem) {
        switch item.kind {
        case .image, .video, .pdf:
            guard let controller = table.window?.windowController as? MainWindowController else { return }
            let table = self.table
            controller.showMedia(MediaGallery.of(rows, host: host?.id, scope: imageScope, webAllowed: remoteAllowed, opening: item), context: mediaContext) { [weak table] shown in
                guard let table else { return nil }
                let visible = table.rows(in: table.visibleRect)
                for index in visible.lowerBound..<visible.upperBound {
                    guard let row = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? MediaRow, let frame = row.frame(ofMedia: shown.id) else { continue }
                    let inTable = row.convert(frame, to: table)
                    guard table.visibleRect.contains(inTable) else { continue }
                    return table.convert(inTable, to: nil)
                }
                return nil
            }
        case .page:
            (table.window?.windowController as? MainWindowController)?.showOnCard(item)
        case .file where item.isMarkdown:
            (table.window?.windowController as? MainWindowController)?.showOnCard(item)
        case .audio, .file:
            mediaContext.openOutside(item)
        }
    }

    /// What a row of media offers on a right click.
    func mediaMenu(_ item: MediaItem) -> NSMenu {
        let menu = NSMenu()
        let context = mediaContext
        menu.addItem(ActionItem(String(localized: "查看")) { [weak self] in self?.openMedia(item) })
        menu.addItem(ActionItem(String(localized: "拷贝")) { context.copyToPasteboard(item) })
        menu.addItem(ActionItem(String(localized: "在外部打开")) { context.openOutside(item) })
        return menu
    }
}
