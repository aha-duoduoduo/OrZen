import AppKit
import OrZenKit

/// The viewer's buttons: take one out of what waits to be sent, copy, save, share, put it on a
/// card, open it elsewhere, close.
extension MediaViewer {
    func makeButtons() {
        @discardableResult
        func add(_ symbol: String, _ label: String, size: CGFloat = 14, _ action: @escaping (MediaViewer, BarButton) -> Void) -> BarButton {
            let button = BarButton(symbol: symbol, label: label, help: label, symbolSize: size)
            button.action = { [weak self, weak button] in if let self, let button { action(self, button) } }
            buttons.append(button)
            actions.addSubview(button)
            return button
        }
        // Taking one out comes first, far from closing, and the rest keep their places.
        if gallery.remove != nil {
            add("trash", String(localized: "移除")) { viewer, _ in viewer.removeItem() }
        }
        copyButton = add(StepSymbols.copy, String(localized: "拷贝")) { viewer, _ in viewer.copyItem() }
        add("square.and.arrow.down", String(localized: "保存")) { viewer, _ in viewer.saveItem() }
        add("square.and.arrow.up", String(localized: "分享")) { viewer, button in viewer.shareItem(from: button) }
        if gallery.remove == nil {
            add("sidebar.right", String(localized: "放到卡片")) { viewer, _ in
                let item = viewer.gallery.items[viewer.index]
                viewer.close()
                viewer.onCard?(item)
            }
        }
        add(StepSymbols.openOutside, String(localized: "在外部打开")) { viewer, _ in viewer.openOutside() }
        add("xmark", String(localized: "关闭"), size: 13) { viewer, _ in viewer.close() }
    }

    func outward(_ use: @escaping @MainActor (URL) -> Void) {
        let item = gallery.items[index]
        let context = self.context
        Task {
            guard let copy = await context.copy(item) else { return }
            use(copy)
        }
    }

    /// Copied, the button shows a check for a moment, as copying in the transcript does.
    func copyItem() {
        context.copyToPasteboard(gallery.items[index])
        guard let copyButton else { return }
        copiedReset?.cancel()
        copyButton.show(symbol: StepSymbols.copied, label: String(localized: "已拷贝"))
        let reset = DispatchWorkItem { [weak copyButton] in copyButton?.show(symbol: StepSymbols.copy, label: String(localized: "拷贝")) }
        copiedReset = reset
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: reset)
    }

    func saveItem() {
        let item = gallery.items[index]
        outward { [weak self] file in
            guard let window = self?.window else { return }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = item.fileName
            panel.beginSheetModal(for: window) { response in
                guard response == .OK, let target = panel.url else { return }
                try? FileManager.default.removeItem(at: target)
                try? FileManager.default.copyItem(at: file, to: target)
            }
        }
    }

    func shareItem(from button: NSView) {
        outward { file in
            NSSharingServicePicker(items: [file]).show(relativeTo: button.bounds, of: button, preferredEdge: .maxY)
        }
    }

    func openOutside() {
        if case .source(let source) = gallery.items[index].origin, MediaItem.isWeb(source), let url = URL(string: source) {
            NSWorkspace.shared.open(url)
            return
        }
        context.openOutside(gallery.items[index])
    }

    func removeItem() {
        let item = gallery.items[index]
        gallery.remove?(item)
        close()
    }
}
