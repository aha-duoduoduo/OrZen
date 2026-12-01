import CoreGraphics
import Foundation
import OrZenKit

/// Where what an answer shows goes in its row. Several pictures share rows of one height that
/// fill the column; a video is a picture until it plays; a sound and a file are one line.
enum MediaMetrics {
    static let gap: CGFloat = 6
    static let soundHeight: CGFloat = 52
    /// A sound and a file are one width: one under the other, they line up.
    static let soundWidth: CGFloat = 400
    static let fileHeight: CGFloat = 68
    static let fileWidth: CGFloat = soundWidth
    /// Until a video's first frame says its shape.
    static let videoShape = CGSize(width: 1280, height: 720)
    #if os(macOS)
    private static let rowHeight: CGFloat = 220
    #else
    private static let rowHeight: CGFloat = 148
    #endif

    /// A picture of `size` filling `box`, centered, cut where it runs over.
    static func filling(_ size: CGSize, in box: CGRect) -> CGRect {
        let scale = max(box.width / size.width, box.height / size.height)
        let width = size.width * scale, height = size.height * scale
        return CGRect(x: box.midX - width / 2, y: box.midY - height / 2, width: width, height: height)
    }

    /// Each ref's frame in the column, and their height.
    static func layout(_ refs: [MediaRef], column: CGFloat, scope: String) -> (frames: [CGRect], height: CGFloat) {
        guard let first = refs.first else { return ([], 0) }
        let store = ImageStore.shared
        switch first.kind {
        case .image:
            let sizes = refs.map { store.size(MediaItem.key($0, scope: scope)) }
            if refs.count == 1 {
                let size = ImageMetrics.size(sizes[0], column: column)
                return ([CGRect(origin: .zero, size: size)], size.height)
            }
            return pictures(sizes, column: column)
        case .video:
            let size = ImageMetrics.size(store.size("poster|" + MediaItem.key(first, scope: scope)).flatMap { $0 == .zero ? nil : $0 } ?? videoShape, column: column)
            return ([CGRect(origin: .zero, size: size)], size.height)
        case .audio:
            return ([CGRect(x: 0, y: 0, width: min(column, soundWidth), height: soundHeight)], soundHeight)
        case .pdf, .page, .file:
            return ([CGRect(x: 0, y: 0, width: min(column, fileWidth), height: fileHeight)], fileHeight)
        }
    }

    /// Rows of pictures of one height, each as full as the pictures in it make it; the last, when
    /// it has too few to fill the column, keeps the usual height. Each fits the column at most.
    private static func pictures(_ sizes: [CGSize?], column: CGFloat) -> (frames: [CGRect], height: CGFloat) {
        let shapes: [CGFloat] = sizes.map { size in
            guard let size, size.width > 0, size.height > 0 else { return 4 / 3 }
            return max(0.4, min(3, size.width / size.height))
        }
        var frames: [CGRect] = []
        var y: CGFloat = 0
        var start = 0
        while start < shapes.count {
            var end = start
            var total: CGFloat = 0
            var height = rowHeight
            while end < shapes.count {
                total += shapes[end]
                end += 1
                let room = column - gap * CGFloat(end - start - 1)
                height = room / total
                // A last picture does not take a row alone: it joins this one.
                if height <= rowHeight, shapes.count - end != 1 { break }
            }
            height = floor(min(height, rowHeight))
            var x: CGFloat = 0
            for index in start..<end {
                let width = floor(shapes[index] * height)
                frames.append(CGRect(x: x, y: y, width: width, height: height))
                x += width + gap
            }
            y += height + gap
            start = end
        }
        return (frames, y - gap)
    }
}
