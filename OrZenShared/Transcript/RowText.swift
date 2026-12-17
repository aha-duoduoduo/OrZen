import OrZenKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum RowText {
    static func line(_ text: String, _ color: PlatformColor, font: PlatformFont = Theme.meta()) -> NSAttributedString {
        TextStyles.plain(text, font: font, color: color, line: Theme.metaLine, paragraph: TextStyles.paragraph(line: Theme.metaLine, wrap: .byTruncatingTail))
    }

    static func reverted(_ count: Int) -> NSAttributedString {
        line(String(localized: "已回退 \(count) 轮"), Theme.t3)
    }

    /// How the turn went, after its clock: how long it has worked or worked, or that it waits in
    /// the queue or failed; the agent and model only when they changed from the turn before.
    static func header(_ header: TurnHeader) -> NSAttributedString {
        let text = NSMutableAttributedString()
        if header.showsAgent {
            text.append(line(header.agent, Theme.t2, font: Theme.meta(.medium)))
            if let model = header.model { text.append(line("  " + model, Theme.t3)) }
        }
        let state: String
        var color = Theme.t2
        let numbers = PlatformFont.monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
        var font = Theme.meta()
        switch header.phase {
        case .running(let since, let waited):
            let seconds = TimeText.date(since).map { Date().timeIntervalSince($0) - waited / 1000 } ?? 0
            state = TimeText.clock(seconds: max(0, seconds))
            color = Theme.t2
            font = numbers
        case .waiting(let worked):
            state = worked.map { TimeText.duration(milliseconds: $0) } ?? ""
        case .queued: state = String(localized: "排队中")
        case .failed:
            state = String(localized: "没有完成")
            color = Theme.fail
        case .done(let duration):
            if let duration {
                state = TimeText.duration(milliseconds: duration)
            } else {
                state = header.steps > 0 ? String(localized: "\(header.steps) 步") : ""
            }
        }
        if !state.isEmpty {
            if text.length > 0 { text.append(line(" · ", Theme.t3)) }
            text.append(line(state, color, font: font))
        }
        return text
    }

    /// What a step did: its object after its icon (a verb only where the icon cannot say it), a
    /// change's line counts in their colors, then how it went. A line of several says each kind
    /// with its number, the first kind's icon being the line's own.
    static func step(_ step: Step) -> NSAttributedString {
        let text = NSMutableAttributedString()
        if !step.counts.isEmpty {
            for (index, count) in step.counts.enumerated() {
                if index > 0 {
                    text.append(line("    ", Theme.t3))
                    text.append(StepSymbols.inline(count.icon, color: Theme.t2))
                    text.append(line(" ", Theme.t3))
                }
                text.append(line(count.text, Theme.t2))
            }
            if step.more > 0 { text.append(line("    + \(step.more)", Theme.t3)) }
            if step.failed > 0 {
                text.append(line("    \(step.failed) ", Theme.stepFail))
                text.append(StepSymbols.inline(StepSymbols.failed, color: Theme.stepFail))
            }
            return text
        }
        // Cut at its end, a command too: cut in the middle, a chain of commands kept pieces of
        // two words that read as neither.
        if !step.verb.isEmpty { text.append(line(step.verb, Theme.t2)) }
        if !step.what.isEmpty {
            if text.length > 0 { text.append(line("  ", Theme.t3)) }
            text.append(line(step.what, step.icon == .think ? Theme.t3 : Theme.t2, font: step.monospace ? Theme.mono : Theme.meta()))
        }
        if !step.note.isEmpty { text.append(line("  " + step.note, Theme.faint)) }
        counts(added: step.added, removed: step.removed, into: text)
        if !step.after.isEmpty {
            let failed = step.glyph == .failed && !step.answered
            text.append(line("  " + step.after, step.answered ? Theme.t1 : (failed ? Theme.stepFail : Theme.t3)))
        }
        return text
    }

    static func summary(_ summary: Summary) -> NSAttributedString {
        let text = NSMutableAttributedString(attributedString: line(summary.text, Theme.t2))
        if !summary.detail.isEmpty { text.append(line("  " + summary.detail, Theme.t3)) }
        counts(added: summary.added, removed: summary.removed, into: text)
        if summary.text.isEmpty, text.string.hasPrefix("  ") { text.deleteCharacters(in: NSRange(location: 0, length: 2)) }
        return text
    }

    private static func counts(added: Int, removed: Int, into text: NSMutableAttributedString) {
        guard added > 0 || removed > 0 else { return }
        let numbers = PlatformFont.monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
        if added > 0 { text.append(line("  +\(added)", Theme.addedText, font: numbers)) }
        if removed > 0 { text.append(line("  −\(removed)", Theme.removedText, font: numbers)) }
    }

    /// A step's icon: its kind, lit while it runs, red when it failed.
    static func glyph(_ step: Step) -> Glyph {
        let tone: SymbolTone = switch step.glyph {
        case .running: .live
        case .failed: .failed
        default: .quiet
        }
        return .symbol(StepSymbols.name(step.icon), tone)
    }

    static func glyph(_ summary: Summary) -> Glyph {
        switch summary.icon {
        case .files: .symbol(StepSymbols.name(.files), .quiet)
        case .file: .symbol(StepSymbols.name(.file), .quiet)
        case .agents: .symbol(StepSymbols.name(.agents), summary.running ? .live : .quiet)
        }
    }

    /// The turn's line says how the work went before how long: turning while it works, a check
    /// once done, waiting on you, held in the queue, failed. Not a clock: the time is how long it
    /// worked, not a time of day.
    static func glyph(_ header: TurnHeader) -> Glyph {
        switch header.phase {
        case .running: .working
        case .waiting: .needs
        case .queued: .paused
        case .done: .check
        case .failed: .failed
        }
    }

    static func code(_ code: String, language: String?, folded: Bool, measurer: TextMeasurer) -> (text: NSAttributedString, size: CGSize, hiddenLines: Int) {
        let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
        let shown = folded ? lines.prefix(Theme.codeFoldLines).joined(separator: "\n") : code
        let string = TextStyles.code(shown, language: language)
        let width = measurer.size(string, width: 100_000).width
        return (string, CGSize(width: width, height: CGFloat(folded ? Theme.codeFoldLines : lines.count) * Theme.codeLine),
                folded ? lines.count - Theme.codeFoldLines : 0)
    }
}
