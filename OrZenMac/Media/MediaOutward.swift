import AppKit
import OrZenKit

/// What leaves the app on the Mac: a copy of the file, named as it should be (`MediaContext.copy`),
/// on the pasteboard or opened where the system opens it.
extension MediaContext {
    func openOutside(_ item: MediaItem) {
        Task {
            guard let copy = await copy(item) else { return }
            NSWorkspace.shared.open(copy)
        }
    }

    /// The file, and a picture as itself too, for apps that take one and not a file.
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
