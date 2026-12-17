import AppKit
import OrZenKit

extension MediaContext {
    func openOutside(_ item: MediaItem) {
        Task {
            guard let copy = await copy(item) else { return }
            NSWorkspace.shared.open(copy)
        }
    }

    func copyToPasteboard(_ item: MediaItem) {
        Task {
            guard let copy = await copy(item) else { return }
            NSPasteboard.general.clearContents()
            var objects: [NSPasteboardWriting] = [copy as NSURL]
            if item.kind == .image, let image = NSImage(contentsOf: copy) { objects.insert(image, at: 0) }
            NSPasteboard.general.writeObjects(objects)
        }
    }
}
