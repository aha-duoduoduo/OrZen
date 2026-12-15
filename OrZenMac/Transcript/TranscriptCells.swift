import AppKit
import OrZenKit
import SwiftUI

/// The transcript's rows as views: each row's cell, configured from what the build measured (the
/// words of the one-line rows are `RowText`, shared with the phone), and what the cells' buttons do.
extension TranscriptController {
    /// Goes to the conversation a line names; on another machine, that machine's, when this app
    /// reaches it.
    func goTo(link: String, on machine: String?) -> () -> Void {
        { [weak self] in
            guard let self, let app = self.app, let host = self.host else { return }
            let there = machine.flatMap { app.host(hostId: $0) } ?? host
            app.selection = .conversation(host: there.id, id: link)
        }
    }

    /// The answer a block is part of: blocks are named by its item and their place in it; a plan
    /// waiting for you is not an answer.
    private func answerId(_ row: TranscriptRow) -> String? {
        row.id.contains("#plan") ? nil : row.id.split(separator: "#").first.map(String.init)
    }

    /// The whole answer a block is part of, as written, to copy at once.
    private func answer(_ row: TranscriptRow) -> (() -> String?)? {
        answerId(row).map { id in { [weak self] in self?.model?.items[id]?.text } }
    }

    func makeCell(_ row: TranscriptRow, at index: Int, _ tableView: NSTableView) -> TranscriptCell {
        let gap = Theme.gap(row.gap)
        switch row.content {
        case .user(let message):
            let cell = reuse(BubbleCell.self, tableView)
            let measured = text(row)
            let folded = TranscriptLayout.isFolded(row, opened: model?.openedBlocks ?? [], text: measured)
            let hidden = folded ? BubbleMetrics.hiddenLines(measured?.size.height ?? 0) : 0
            cell.configure(measured, queued: message.queued, joined: message.joined, hiddenLines: hidden, relayed: message.relayed, foldMark: message.foldMark,
                           attachments: message.attachments) { [weak self] tile, attachment in self?.setUp(tile, attachment) { self?.openMedia($0) } }
            cell.onOpen = { [weak self] in self?.openBlock(row.id) }
            cell.onFold = { [weak self] in self?.fold(relayed: message.folds ?? row.id) }
            cell.onMenu = { [weak self, weak cell] in
                guard let self, let app = self.app, let host = self.host, let model = self.model, let turnId = row.turnId else { return nil }
                let target = MessageTarget(host: host.id, conversationId: model.id, turnId: turnId, text: message.text, attachments: message.attachments)
                // A subagent's task, a message sent into a running turn or one you did not type is only copied.
                return MessageMenu.make(app: app, target: target, faded: row.faded, joined: message.joined || model.readOnly || message.relayed, window: cell?.window)
            }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .reverted(let run):
            let cell = reuse(LineCell.self, tableView)
            cell.configure(RowText.reverted(run.count), id: row.id, glyph: nil, chevron: .always, open: run.expanded) { [weak self] in
                self?.toggleTurn(run.key, row: row.id)
            }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .block(.media(let refs)):
            return mediaCell(refs, tableView, gap: gap)
        case .header(let header):
            let cell = reuse(LineCell.self, tableView)
            let toggle: (() -> Void)? = header.steps > 0 ? { [weak self] in self?.toggleTurn(header.turnId, row: row.id) } : nil
            var running = false
            if case .running = header.phase { running = true }
            cell.configure(RowText.header(header), id: row.id, glyph: RowText.glyph(header), chevron: header.steps > 0 ? .always : nil, open: header.expanded,
                           shimmer: running, onClick: toggle)
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .step(let step):
            let cell = reuse(LineCell.self, tableView)
            if let link = step.link, !row.isSource {
                let goTo = goTo(link: link, on: step.linkMachine)
                cell.configure(RowText.step(step), id: row.id, glyph: RowText.glyph(step), expands: false, goTo: goTo, onClick: goTo)
                cell.place(gap: gap, width: columnWidth)
                return cell
            }
            // Where a message came from opens to it, by the line itself; the conversation that
            // sent it is the quiet mark's. No icon: its words start where the answers' do.
            if row.isSource {
                cell.configure(RowText.step(step), id: row.id, glyph: nil, whenCut: step.opensWhenCut, open: step.opened,
                               goTo: step.link.map { goTo(link: $0, on: step.linkMachine) }) { [weak self] in
                    self?.toggleSource(step.key ?? row.id, row: row.id)
                }
                cell.place(gap: gap, width: columnWidth)
                return cell
            }
            var open: (() -> Void)? = step.opens ? { [weak self] in self?.toggle(step: step.key ?? row.id, row: row.id) } : nil
            // A changed file: its changes, on the right.
            if let path = step.diffPath, let turn = step.diffTurn {
                open = { [weak self] in self?.scrollView.transcriptActions?.openLink(DiffLink.make(turn: turn, path: path)) }
            }
            cell.configure(RowText.step(step), id: row.id, glyph: RowText.glyph(step), indent: CGFloat(step.depth) * 20,
                           chevron: step.opens || step.diffPath != nil ? .always : nil, whenCut: step.opensWhenCut, open: step.opened,
                           shimmer: step.glyph == .running, onClick: open)
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .detail(let detail) where detail.style == .image:
            return stepImageCell(detail, tableView, gap: gap)
        case .detail(let detail) where detail.style == .audio:
            return stepAudioCell(detail, tableView, gap: gap)
        case .detail(let detail):
            let cell = reuse(DetailCell.self, tableView)
            let measured = text(row)
            let translation = detail.translatable.map { _ in (translated: detail.translated, waiting: detail.translating) }
            cell.configure(measured, indent: DetailMetrics.indent(detail), left: DetailMetrics.left(detail), hiddenLines: DetailMetrics.hiddenLines(detail),
                           translation: translation) { [weak self] in self?.openBlock(row.id) }
            cell.onTranslate = detail.translatable.map { id in { [weak self] in self?.toggleTranslation(id) } }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .summary(let summary):
            let cell = reuse(LineCell.self, tableView)
            var open: (() -> Void)?
            if summary.icon == .agents {
                open = { [weak self] in self?.onShowAgents?() }
            } else if let key = summary.key {
                open = { [weak self] in self?.toggle(step: key, row: row.id) }
            }
            cell.configure(RowText.summary(summary), id: row.id, glyph: RowText.glyph(summary),
                           chevron: summary.key == nil && summary.icon != .agents ? nil : .always, open: summary.opened, onClick: open)
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .notice(let notice):
            let cell = reuse(NoticeCell.self, tableView)
            cell.configure(notice, text: texts[row.id]?.text ?? TextStyles.notice(notice))
            cell.onRetry = { [weak self, weak cell] in self?.retry(turnId: row.turnId, window: cell?.window) }
            cell.onCancelResume = { [weak self] task in self?.host?.cancelTask(task) }
            cell.modelMenu = { [weak self, weak cell] in self?.modelMenu(turnId: row.turnId, window: cell?.window) ?? NSMenu() }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .block(.code(let language, let code, let depth)):
            let cell = reuse(CodeCell.self, tableView)
            let shown = RowText.code(code, language: language, folded: isFolded(row), measurer: measurer)
            cell.configure(code: code, shown: shown.text, size: shown.size, language: language, hiddenLines: shown.hiddenLines) { [weak self] in
                self?.openBlock(row.id)
            }
            cell.place(gap: gap, width: columnWidth, indent: TextStyles.listIndent(depth))
            return cell
        case .block(.table(let alignments, let header, let body, let depth)):
            let cell = reuse(TableCell.self, tableView)
            let indent = TextStyles.listIndent(depth)
            cell.configure(TableLayout.make(alignments: alignments, header: header, rows: body, width: columnWidth - indent, measurer: measurer),
                           answer: answer(row))
            cell.place(gap: gap, width: columnWidth, indent: indent)
            return cell
        case .block(.math(let latex, let raw, let depth)) where text(row) == nil:
            let cell = reuse(MathCell.self, tableView)
            cell.configure(latex: latex, raw: raw, answer: answer(row))
            cell.place(gap: gap, width: columnWidth, indent: TextStyles.listIndent(depth))
            return cell
        case .block(.rule):
            let cell = reuse(RuleCell.self, tableView)
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .block:
            let cell = reuse(TextCell.self, tableView)
            cell.configure(text(row), answer: answer(row),
                           waiting: answerId(row).map { model?.translating.contains($0) == true } ?? false)
            cell.setTranslate(row.translate) { [weak self] in if let id = row.translate?.itemId { self?.toggleTranslation(id) } }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .actions(let actions):
            let cell = reuse(ActionsCell.self, tableView)
            cell.configure(actions)
            cell.onFiles = actions.files?.key.map { key in { [weak self] in self?.toggle(step: key, row: row.id) } }
            cell.onCopy = { [weak self] in self?.answerText(actions.itemId) }
            cell.onBranch = { [weak self] in self?.branch(turnId: actions.turnId) }
            cell.onTranslate = { [weak self] in self?.toggleTranslation(actions.itemId) }
            cell.show(actions.last || hoveredTurn == actions.turnId, animated: false)
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .fork(let mark):
            let cell = reuse(ForkCell.self, tableView)
            cell.onOpen = { [weak self] in self?.openConversation(mark.conversationId) }
            cell.place(gap: gap, width: columnWidth)
            return cell
        case .space: return reuse(SpacerCell.self, tableView)
        }
    }

    // MARK: What the cells' buttons do

    /// Sends a failed turn's message again, as “Start over from here” does: the turn is put
    /// back and the message sent anew.
    func retry(turnId: String?, window: NSWindow?) {
        guard let app, let host, let target = retryTarget(turnId: turnId) else { return }
        MessageMenu.startOver(app: app, host: host, target: target, text: target.text, attachments: target.attachments.map(\.id), in: window)
    }

    /// A model that could not be used: the others, and once one is picked the message again.
    func modelMenu(turnId: String?, window: NSWindow?) -> NSMenu {
        let menu = NSMenu()
        guard let host, let model, let conversation = host.conversations[model.id] else { return menu }
        ModelMenu.add(to: menu, agents: host.agents, current: host.agent(conversation.agent), chosen: conversation.model) { [weak self] agent, chosen in
            guard let self, let app = self.app, let target = self.retryTarget(turnId: turnId) else { return }
            app.retry(target, agent: agent, model: chosen) { files in
                await RewindReview.present(host: host, target: target, files: files, window: window)
            }
        }
        return menu
    }
}
