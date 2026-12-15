#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// Files sent with a message, above its bubble: pictures and videos as square tiles, other files as chips
/// naming them, in rows that end at the column's right edge.
enum AttachmentMetrics {
    static let tile: CGFloat = 88
    #if os(macOS)
    static var chip: CGFloat { max(44, Theme.metaLine + ceil(Theme.capSize * 1.45) + 10) }
    #else
    static let chip: CGFloat = 44
    #endif
    static let gap: CGFloat = 6

    static func chipWidth(_ attachment: AttachmentRef) -> CGFloat {
        let name = NSAttributedString(string: attachment.name, attributes: [.font: Theme.meta(.medium)]).size().width
        return min(240, max(128, ceil(name) + 12 + 20 + 10 + 12))
    }

    /// Each attachment's frame from the right edge of `width`, and the rows' height.
    static func layout(_ attachments: [AttachmentRef], width: CGFloat) -> (frames: [CGRect], height: CGFloat) {
        guard !attachments.isEmpty else { return ([], 0) }
        var rows: [[(Int, CGSize)]] = [[]]
        var used: CGFloat = 0
        for (index, attachment) in attachments.enumerated() {
            let visual = attachment.isImage || MediaKind.of(attachment) == .video
            let size = visual ? CGSize(width: tile, height: tile) : CGSize(width: chipWidth(attachment), height: chip)
            if !rows[rows.count - 1].isEmpty, used + gap + size.width > width {
                rows.append([])
                used = 0
            }
            used += (rows[rows.count - 1].isEmpty ? 0 : gap) + size.width
            rows[rows.count - 1].append((index, size))
        }
        var frames = Array(repeating: CGRect.zero, count: attachments.count)
        var y: CGFloat = 0
        for row in rows {
            let height = row.map(\.1.height).max() ?? 0
            var x = width
            for (index, size) in row.reversed() {
                x -= size.width
                frames[index] = CGRect(x: x, y: y + (height - size.height), width: size.width, height: size.height)
                x -= gap
            }
            y += height + gap
        }
        return (frames, y - gap)
    }
}

/// A picture in a reply: as wide as the column at most, never enlarged, at most 360 high; a
/// box of 120 while it loads, one line when it could not be read.
enum ImageMetrics {
    static let maxHeight: CGFloat = 360
    /// An image under a step: smaller, the step is not the answer.
    static let stepHeight: CGFloat = 200
    static let loading: CGFloat = 120

    static func size(_ image: CGSize?, column: CGFloat, maxHeight: CGFloat = maxHeight) -> CGSize {
        guard let image else { return CGSize(width: column, height: min(loading, maxHeight)) }
        guard image.width > 0, image.height > 0 else { return CGSize(width: column, height: Theme.metaLine) }
        let scale = min(1, column / image.width, maxHeight / image.height)
        return CGSize(width: floor(image.width * scale), height: floor(image.height * scale))
    }
}

/// Your message past twelve lines: its first ten, fading out, and a line under them to open the
/// rest. A pasted log or file no longer fills the screen.
enum BubbleMetrics {
    static var shown: CGFloat { 10 * Theme.readLine }
    static var footer: CGFloat { max(22, Theme.metaLine + 4) }
    static func folds(_ height: CGFloat) -> Bool { height > 12 * Theme.readLine + 1 }
    static func hiddenLines(_ height: CGFloat) -> Int { max(1, Int(((height - shown) / Theme.readLine).rounded())) }

    /// A message of two or three lines as narrow as it goes without another line, so its last line
    /// is not a word or two under full ones.
    static func balancedWidth(_ text: NSAttributedString, maxWidth: CGFloat, measurer: TextMeasurer) -> CGFloat {
        let height = measurer.size(text, width: maxWidth).height
        guard height > Theme.readLine * 1.5, height < Theme.readLine * 3.5 else { return maxWidth }
        var narrow = maxWidth / 2, wide = maxWidth
        while wide - narrow > 2 {
            let middle = (narrow + wide) / 2
            if measurer.size(text, width: middle).height > height { narrow = middle } else { wide = middle }
        }
        return ceil(wide)
    }
}

/// A message the user did not type, opened from the line that says where it came from: the whole
/// of it in a quiet box under that line, both at the column's edge as the answers are, the mark
/// that folds it after its last word.
enum RelayMetrics {
    static let padding = PlatformInsets(top: 8, left: 12, bottom: 8, right: 12)
    static func textWidth(column: CGFloat) -> CGFloat { max(64, column - padding.left - padding.right) }
    static func height(text: CGFloat) -> CGFloat { padding.top + text + padding.bottom }
}

/// An opened step's box: under the step's text, padded 8 and 12, folded after 12 lines. The
/// text is as wide as the box and carries the side padding itself.
enum DetailMetrics {
    static let foldLines = 12
    static let padding = PlatformInsets(top: 8, left: 12, bottom: 8, right: 12)
    static var footer: CGFloat { max(22, Theme.metaLine + 4) }
    /// A thought in English: a row under its words, the translate button at its right end.
    static let translateRow: CGFloat = 24

    /// A subagent's task and report pad their text to where its steps' text starts.
    static func left(_ detail: StepDetail) -> CGFloat { detail.aroundSteps ? Theme.stepIcon + 8 : padding.left }

    /// Where the box starts: under the step's text, which follows its glyph; under a line with
    /// none, where the answers start.
    static func indent(_ detail: StepDetail) -> CGFloat { detail.underSource ? 0 : CGFloat(detail.depth) * 20 + Theme.stepIcon + 8 }
    static func textWidth(_ detail: StepDetail, column: CGFloat) -> CGFloat { max(64, column - indent(detail)) }
    static func height(text: CGFloat, folded: Bool) -> CGFloat { padding.top + text + padding.bottom + (folded ? footer : 0) }

    static func hiddenLines(_ detail: StepDetail) -> Int {
        detail.full ? 0 : max(0, TranscriptLayout.lineCount(detail.text) - foldLines)
    }
}

enum NoticeMetrics {
    /// Above and below a line that ends with a button: the button (24) is taller than the line (18).
    static let buttonRoom: CGFloat = 3
    static let maxLines: CGFloat = 4
    /// Room kept at the end of the first line for “Retry” or “Switch Model”.
    static let button: CGFloat = 76

    /// Where its text starts: after the failure's mark; a plain note, with nothing to mark, on the
    /// column's edge with the text around it.
    static func indent(_ notice: Notice) -> CGFloat { notice.tone == .failure ? Theme.stepIcon + 8 : 0 }

    static func textWidth(_ notice: Notice, column: CGFloat) -> CGFloat {
        max(64, column - indent(notice) - (notice.retry ? button : 0))
    }
}

enum CodeMetrics {
    static let bottom: CGFloat = 12
    static var footer: CGFloat { max(28, Theme.metaLine + 10) }
    static let copyTarget: CGFloat = 44
    static let padding: CGFloat = 16

    /// A block that names its language has a line for the name; one that does not starts with
    /// the same space it ends with.
    static func header(_ language: String?) -> CGFloat { language == nil ? bottom : max(copyTarget, ceil(Theme.capSize * 1.5) + 16) }

    static func textWidth(_ width: CGFloat, bare: Bool) -> CGFloat {
        max(0, width - padding - (bare ? copyTarget + 6 : padding))
    }

    static func height(lines: Int, folded: Bool, language: String?) -> CGFloat {
        max(copyTarget, header(language) + CGFloat(lines) * Theme.codeLine + (folded ? footer : bottom))
    }

    /// Lines longer than the box fade out at its edge, and in at the other once scrolled `x` in, so
    /// a cut line never reads as the end of the code. False while every line fits: no fade then.
    @MainActor static func fadeEdges(_ mask: CAGradientLayer, width: CGFloat, codeWidth: CGFloat, scrolled x: CGFloat) -> Bool {
        let overflow = codeWidth + 2 - width
        guard overflow > 1, width > 0 else { return false }
        let clear = CGColor(gray: 0, alpha: 0), shown = CGColor(gray: 0, alpha: 1)
        let edge = min(0.2, 28 / width)
        mask.startPoint = CGPoint(x: 0, y: 0.5)
        mask.endPoint = CGPoint(x: 1, y: 0.5)
        mask.colors = [x > 1 ? clear : shown, shown, shown, x < overflow - 1 ? clear : shown]
        mask.locations = [0, NSNumber(value: Double(edge)), NSNumber(value: Double(1 - edge)), 1]
        return true
    }
}
