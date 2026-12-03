import AppKit
import OrZenKit
import WebKit

/// A page or a file, on a card of its own: the page in WebKit (kept apart from the browser's data),
/// Markdown set as a document (`DocumentView`), a picture, PDF or video on the viewer's own pages,
/// anything else as text in its language's colors. A file on another machine is read through its Host
/// into a copy, removed with the card. A text file can be changed in place (`FileEditing`). Reloading,
/// editing and opening it outside are in the card's title row.
@MainActor
final class PreviewController: NSViewController, CardContent, WKNavigationDelegate, WKUIDelegate {
    var onCardChange: (() -> Void)?
    private let app: AppModel
    private let resource: PreviewResource
    private let reload = BarButton(symbol: "arrow.clockwise", label: String(localized: "重新载入"), help: String(localized: "重新载入"), symbolSize: 12)
    private let outside = BarButton(symbol: StepSymbols.openOutside, label: String(localized: "在外部打开"), help: String(localized: "在外部打开"), symbolSize: 12)
    private let edit = BarButton(symbol: "pencil", label: String(localized: "编辑"), help: String(localized: "编辑"), symbolSize: 12)
    private let done = BarButton(symbol: "checkmark", label: String(localized: "完成编辑"), help: String(localized: "完成编辑"), symbolSize: 12)
    private let stage = FlippedView()
    private let note = ScaledLabel(wrappingLabelWithString: "")
    private var loaded: LoadedPreview?
    private var loading: Task<Void, Never>?
    private var shown: NSView?
    private var web: WKWebView?
    private var editing: FileEditing<SourceEditor>?
    /// How far down it was read, to come back to once it shows again.
    private var returning: CGFloat?

    init(app: AppModel, resource: PreviewResource) {
        self.app = app
        self.resource = resource
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    var cardSymbol: String { Self.symbol(resource.kind) }
    var cardTitle: String { resource.name }
    var cardDetail: String { editing?.isBehind == true ? String(localized: "未保存") : "" }
    var cardActions: [BarButton] {
        if editing != nil { return [done, outside] }
        let own: [BarButton] = [.web, .page].contains(resource.kind) ? [reload, outside] : resource.kind == .diff ? [] : [outside]
        return canEdit ? [edit] + own : own
    }

    /// A text file that has been read, on a machine whose Host can write it.
    private var canEdit: Bool {
        guard case .file = resource.content, [.markdown, .text, .page].contains(resource.kind) else { return false }
        return loaded != nil && resource.host?.offers("files.write") == true
    }

    override func loadView() {
        let root = PreviewRootView()
        root.onLayout = { [weak self] in self?.place() }
        reload.action = { [weak self] in self?.reloadPreview() }
        outside.action = { [weak self] in self?.openOutside() }
        edit.action = { [weak self] in self?.startEditing() }
        done.action = { [weak self] in self?.finishEditing() }
        note.scaledFont = { Theme.meta() }
        note.textColor = Theme.t3
        note.alignment = .center
        for view in [stage, note] as [NSView] { root.addSubview(view) }
        view = root
        show()
    }

    /// Pages pause their sound and video while the card is behind another or put away.
    override func viewWillAppear() {
        super.viewWillAppear()
        web?.setAllMediaPlaybackSuspended(false)
    }

    override func viewDidDisappear() {
        super.viewDidDisappear()
        web?.setAllMediaPlaybackSuspended(true)
    }

    // MARK: Showing

    private func show() {
        let next = resource
        switch next.content {
        case .web(let url):
            let web = page()
            web.load(URLRequest(url: url))
            display(web)
        case .diff(let turn, let path):
            note.stringValue = String(localized: "正在读取…")
            display(nil)
            loading = Task { [weak self] in
                do {
                    guard let host = next.host, let conversation = next.conversationId else { return }
                    let patch = try await host.diff(conversationId: conversation, turnId: turn, path: path)
                    guard let self, !Task.isCancelled else { return }
                    self.display(TextPreview(text: TextStyles.patch(patch), numbered: false))
                } catch {
                    guard let self, !Task.isCancelled else { return }
                    self.note.stringValue = error.localizedDescription
                }
            }
        case .file, .attachment:
            if next.kind == .video { return showVideo(next) }
            note.stringValue = String(localized: "正在读取…")
            display(nil)
            loading = Task { [weak self] in
                do {
                    let ready = try await PreviewLoader.load(next)
                    guard let self, !Task.isCancelled else { return ready.removeCopy() }
                    self.loaded?.removeCopy()
                    self.loaded = ready
                    self.present(ready, as: next)
                    self.onCardChange?()
                } catch {
                    guard let self, !Task.isCancelled else { return }
                    self.note.stringValue = Self.failure(error, remote: next.isRemote)
                }
            }
        }
    }

    /// A video or sound plays where it is on this Mac, and by address from another machine's copy.
    private func showVideo(_ resource: PreviewResource) {
        guard let item = resource.mediaItem else { return }
        var local: URL?
        if case .file(let path, _) = resource.content, !resource.isRemote { local = URL(fileURLWithPath: path) }
        let stage = VideoStage(item: item, context: MediaContext(host: resource.host, conversationId: resource.conversationId), file: local)
        display(stage)
        stage.play()
    }

    private func present(_ ready: LoadedPreview, as resource: PreviewResource) {
        switch resource.kind {
        case .web, .page:
            let web = page()
            // Its own folder too, for what the page loads beside it.
            web.loadFileURL(ready.url, allowingReadAccessTo: ready.url.deletingLastPathComponent())
            display(web)
        case .picture, .document:
            guard let item = resource.mediaItem else { return }
            let context = MediaContext(host: resource.host, conversationId: resource.conversationId)
            display(resource.kind == .picture ? ImagePage(item: item, context: context, file: ready.url) : PDFPage(item: item, context: context, file: ready.url))
        case .video:
            break
        case .markdown:
            guard let document = ready.document else { return }
            var path: String?
            if case .file(let file, _) = resource.content { path = file }
            let view = DocumentView(document, path: path, host: resource.host, conversationId: resource.conversationId)
            display(view)
            returnToPlace(in: view)
        case .diff:
            break
        case .text:
            var line: Int?
            if case .file(_, let at) = resource.content { line = at }
            let preview = TextPreview(text: ready.text ?? NSAttributedString(), numbered: true, line: line)
            display(preview)
            returnToPlace(in: preview)
        }
    }

    /// A page or a file follows no conversation.
    func cardCameForward() {}

    /// The card is closed: the copy of a file goes, a page stops loading.
    func cardClosed() {
        loading?.cancel()
        editing?.saveLast { [app] in app.lastError = $0 }
        editing = nil
        loaded?.removeCopy()
        loaded = nil
        web?.stopLoading()
        if let stage = shown as? VideoStage, stage.isShowingPlayback { MediaPlayback.shared.stop() }
        display(nil)
    }

    private func display(_ next: NSView?) {
        if shown !== next {
            shown?.removeFromSuperview()
        }
        shown = next
        if let next, next.superview !== stage {
            stage.addSubview(next)
            next.frame = stage.bounds
        }
        note.isHidden = next != nil
        view.needsLayout = true
    }

    private static func symbol(_ kind: PreviewResource.Kind) -> String {
        switch kind {
        case .web: "globe"
        case .page: "safari"
        case .markdown: "doc.richtext"
        case .picture: "photo"
        case .document: "doc.richtext"
        case .video: "play.rectangle"
        case .text: "doc.text"
        case .diff: "plus.forwardslash.minus"
        }
    }

    /// Room under text, clear of the card's corners.
    private static let textFoot: CGFloat = 12

    private static func failure(_ error: Error, remote: Bool) -> String {
        if (error as? CocoaError)?.code == .fileReadCorruptFile { return String(localized: "不是文本文件") }
        return remote ? String(localized: "读不到这个文件：\(error.localizedDescription)") : error.localizedDescription
    }

    // MARK: Actions

    private func startEditing() {
        guard editing == nil else { return }
        let fraction = (shown as? NSScrollView)?.readFraction ?? 0
        loading = Task { [weak self] in
            guard let self else { return }
            do {
                guard case .file(let path, _) = self.resource.content, let host = self.resource.host else { return }
                let editing = try await FileEditing<SourceEditor>.open(path, on: host, in: self.resource.conversationId)
                guard !Task.isCancelled else { return }
                editing.onChange = { [weak self] in self?.onCardChange?() }
                self.editing = editing
                self.display(editing.editor)
                self.view.window?.makeFirstResponder(editing.editor.focusTarget)
                self.onCardChange?()
                // Once it has its size, at about where it was being read.
                DispatchQueue.main.async { editing.editor.open(at: fraction) }
            } catch {
                guard !Task.isCancelled, let window = self.view.window else { return }
                let alert = NSAlert()
                alert.messageText = String(localized: "不能编辑")
                alert.informativeText = error.localizedDescription
                alert.addButton(withTitle: String(localized: "好"))
                _ = await alert.beginSheetModal(for: window)
            }
        }
    }

    /// Goes back to reading once the file says what was typed, at about the same place. A file
    /// that could not be written stays open, with what was typed.
    private func finishEditing() {
        guard let editing else { return }
        Task { [weak self] in
            guard await editing.save(), let self, self.editing === editing else { return }
            self.returning = editing.editor.readFraction
            self.editing = nil
            self.show()
            self.onCardChange?()
        }
    }

    private func returnToPlace(in view: NSScrollView) {
        guard let returning else { return }
        self.returning = nil
        self.view.layoutSubtreeIfNeeded()
        view.readFraction = returning
    }

    private func reloadPreview() {
        if case .web = resource.content { web?.reload() } else { show() }
    }

    /// A page in the browser; a file on this Mac in the editor its folder opens in, a copy of one
    /// from another machine in the app that opens its kind.
    private func openOutside() {
        switch resource.content {
        case .web(let url): NSWorkspace.shared.open(web?.url ?? url)
        case .file(let path, let line):
            if resource.isRemote, let url = loaded?.url { NSWorkspace.shared.open(url) }
            else if !resource.isRemote, resource.kind == .picture || resource.kind == .document || resource.kind == .video { NSWorkspace.shared.open(URL(fileURLWithPath: path)) }
            else if !resource.isRemote { OpenWith.openFile(path, line: line) }
        case .attachment:
            if let url = loaded?.url { NSWorkspace.shared.open(url) }
        case .diff: break
        }
    }

    // MARK: Pages

    private func page() -> WKWebView {
        if let web { return web }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: stage.bounds, configuration: configuration)
        web.navigationDelegate = self
        web.uiDelegate = self
        self.web = web
        return web
    }

    /// Links to other kinds of address (mail, an app's own) go to the system.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased(), !["http", "https", "file", "about", "data", "blob"].contains(scheme) else {
            return decisionHandler(.allow)
        }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    /// A link meant for a new window opens here instead.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil { webView.load(action.request) }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    /// A load given up for the next one (a redirect, another link) or handed to a download is
    /// not a failure; one that is says why over the page.
    private func failed(_ error: Error) {
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain", error.code == 102 { return }
        note.stringValue = error.localizedDescription
        display(nil)
    }

    private func place() {
        let bounds = view.bounds
        stage.frame = bounds
        // Text ends above the card's rounded corners, so no line is cut by them as it scrolls past.
        let text = shown is TextPreview || shown is SourceEditor || shown is DocumentView
        shown?.frame = text ? CGRect(x: 0, y: 0, width: stage.bounds.width, height: max(0, stage.bounds.height - Self.textFoot)) : stage.bounds
        // Said once, in the middle of the room, as the subagents' empty list is.
        let noteHeight = note.sizeThatFits(CGSize(width: bounds.width - 32, height: .greatestFiniteMagnitude)).height
        note.frame = CGRect(x: 16, y: stage.frame.midY - noteHeight / 2, width: max(0, bounds.width - 32), height: noteHeight)
    }
}

private final class PreviewRootView: NSView {
    var onLayout: (() -> Void)?
    override var isFlipped: Bool { true }
    override func layout() {
        super.layout()
        onLayout?()
    }
}

/// Code and other text to read on the card, in a fixed width, opened at a line when the link
/// named one. A file's lines are numbered and a long one wraps under itself, its number only on its
/// first row, so none is cut at the card's edge; a file's changes scroll sideways.
private final class TextPreview: NSScrollView {
    init(text: NSAttributedString, numbered: Bool, line: Int? = nil) {
        super.init(frame: .zero)
        drawsBackground = false
        hasVerticalScroller = true
        hasHorizontalScroller = !numbered
        autohidesScrollers = true
        scrollerStyle = .overlay
        let view = TranscriptTextView()
        view.textContainerInset = NSSize(width: numbered ? 4 : 16, height: 12)
        view.isVerticallyResizable = true
        view.maxSize = CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        if numbered {
            view.autoresizingMask = [.width]
            view.textContainer?.widthTracksTextView = true
        } else {
            view.isHorizontallyResizable = true
            view.autoresizingMask = []
            view.textContainer?.widthTracksTextView = false
            view.textContainer?.size = CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        }
        // A long file lays out as far as it is read, not all at once.
        view.layoutManager?.allowsNonContiguousLayout = true
        if numbered {
            let numbers = LineNumbers(text.string)
            if let container = view.textContainer { numbers.keepRoom(in: container) }
            view.textStorage?.setAttributedString(LineNumbers.wrapping(text))
            view.drawBehind = { [weak view] rect in if let view { numbers.draw(in: view, rect: rect) } }
        } else {
            view.textStorage?.setAttributedString(text)
        }
        documentView = view
        if let line, line > 1 { DispatchQueue.main.async { [weak view] in view?.reveal(line: line) } }
    }
    required init?(coder: NSCoder) { fatalError() }
}

private extension NSTextView {
    /// Brings a line to the top, three lines of what comes before it above, marked as a found word
    /// is, as the phone shows it.
    func reveal(line: Int) {
        let text = string as NSString
        var location = 0
        for _ in 1..<line {
            let next = text.range(of: "\n", range: NSRange(location: location, length: text.length - location))
            guard next.location != NSNotFound else { break }
            location = next.location + 1
        }
        let range = text.lineRange(for: NSRange(location: location, length: 0))
        textStorage?.addAttribute(.backgroundColor, value: Theme.find, range: range)
        guard let layout = layoutManager, let container = textContainer, let scroll = enclosingScrollView else { return scrollRangeToVisible(range) }
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        layout.ensureLayout(forGlyphRange: NSRange(location: 0, length: NSMaxRange(glyphs)))
        let box = layout.boundingRect(forGlyphRange: glyphs, in: container)
        let lead = 3 * layout.lineFragmentRect(forGlyphAt: glyphs.location, effectiveRange: nil).height
        let bottom = max(0, frame.height - scroll.contentView.bounds.height)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: min(bottom, max(0, box.minY + textContainerOrigin.y - lead))))
        scroll.reflectScrolledClipView(scroll.contentView)
    }
}
