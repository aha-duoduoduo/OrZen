import ImageIO
import OrZenKit
import SwiftUI

/// The request at the top of the composer: the mark of what it asks, its kind, what it is about,
/// and its choices, a number or an icon before each. What is written in the composer under it
/// answers a question in your own words, or declines an agent's permission or plan in words; an
/// extension's request takes its buttons alone.
struct RequestPanel: View {
    let ask: ComposerAsk
    /// Several requests waiting: which of them this is.
    var counter: String?
    /// Its machine, which an extension's picture is fetched from.
    var host: HostModel?
    /// No composer under it, as on the phone's list: a question's own words are typed in a dialog.
    var writes = false
    /// A permission's, plan's or extension's choice taken, with the answer it gives: an extension's
    /// password with it when it takes one.
    let decide: (RequestDecision.Choice, JSONValue) -> Void
    /// The button waiting for its password to be typed.
    @State private var asking: RequestDecision.Choice?
    @State private var typed = ""
    /// A kept password being fetched, behind its owner.
    @State private var fetching = false
    /// A question's own words being typed, with no composer to type them in.
    @State private var wording = false

    var body: some View {
        switch ask.content {
        case .questions(let answering): questions(answering)
        case .decision(let decision): decided(decision)
        }
    }

    private func head(_ mark: RequestMark, _ label: String, counter: String?, back: (() -> Void)? = nil) -> some View {
        HStack(spacing: 8) {
            mark
            if !label.isEmpty {
                Text(label).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
            }
            Spacer(minLength: 8)
            if let back {
                Button(String(localized: "上一个"), action: back).buttonStyle(.plain).font(.orzenMeta).foregroundStyle(Color(Theme.t2))
            }
            if let counter {
                Text(counter).font(.orzenMeta).monospacedDigit().foregroundStyle(Color(Theme.t3))
            }
        }
        .frame(height: 18)
    }

    private func questions(_ answering: QuestionAnswering) -> some View {
        let question = answering.current
        return VStack(alignment: .leading, spacing: 0) {
            // The machine's own, as its choices are: marked by the computer and named by its machine.
            head(ask.machine ? .machine : .ask, ask.machine ? host?.name ?? question.header : question.header,
                 counter: answering.counter, back: answering.step > 0 ? { answering.back() } : nil)
            bold(question.question)
            choices {
                if writes {
                    ChoiceLine(label: question.placeholder ?? String(localized: "自己写"), detail: "", prefix: .icon(.edits), chosen: false, arrow: false, first: true) {
                        wording = true
                    }
                }
                ForEach(Array(question.options.enumerated()), id: \.offset) { index, option in
                    ChoiceLine(label: option.label, detail: option.detail, prefix: question.multiSelect ? .box : .number(index + 1),
                               chosen: answering.isChosen(option.label), arrow: !question.multiSelect, first: index == 0 && !writes) {
                        answering.choose(option.label)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .alert(question.placeholder ?? String(localized: "自己写"), isPresented: Binding(get: { wording }, set: { if !$0 { wording = false; typed = "" } })) {
            TextField(question.placeholder ?? String(localized: "自己写"), text: $typed)
            Button(String(localized: "取消"), role: .cancel) {}
            Button(String(localized: "发送")) {
                let words = typed
                guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                answering.goOn(writing: words)
            }
            .keyboardShortcut(.defaultAction)
            .disabled(typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .id(question.id)
        .transition(.handOff)
        .animation(.easeOut(duration: 0.15), value: answering.step)
    }

    private func decided(_ decision: RequestDecision) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            head(decision.mark, decision.label, counter: counter)
            if !decision.main.isEmpty { bold(decision.main) }
            if !decision.code.isEmpty {
                Text(decision.code)
                    .font(.orzenMono)
                    .foregroundStyle(Color(Theme.t1))
                    .lineLimit(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                    .background(Color(Theme.code), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .padding(.top, 8)
            }
            if !decision.diff.isEmpty {
                DiffPreview(path: decision.file, diff: decision.diff).padding(.top, 8)
            } else if !decision.file.isEmpty || !decision.text.isEmpty {
                Text(decision.file.isEmpty ? decision.text : decision.file)
                    .font(.orzenUI).foregroundStyle(Color(Theme.t1))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }
            if !decision.why.isEmpty {
                Text(decision.why).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }
            if let picture = decision.picture {
                RequestPicture(picture: picture, host: host).padding(.top, 8)
            }
            if !decision.note.isEmpty {
                Text(decision.note).font(.orzenMeta).foregroundStyle(Color(Theme.warm))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }
            choices {
                ForEach(Array(decision.choices.enumerated()), id: \.element.id) { index, choice in
                    ChoiceLine(label: choice.label, detail: choice.detail, prefix: .icon(choice.icon), warm: choice.warm, chosen: false, arrow: false,
                               first: index == 0) {
                        choose(choice, in: decision)
                    }
                }
            }
            .disabled(fetching)
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .id(decision.itemId)
        .transition(.handOff)
        .alert(String(localized: "输入密码"), isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil; typed = "" } })) {
            SecureField(String(localized: "密码"), text: $typed)
            Button(String(localized: "取消"), role: .cancel) {}
            Button(String(localized: "确认")) {
                guard let choice = asking, !typed.isEmpty else { return }
                RequestPasswords.keeper?.save(typed, decision.passwordKey)
                decide(choice, Self.answer(choice, password: typed))
            }
            .keyboardShortcut(.defaultAction)
            .disabled(typed.isEmpty)
        }
    }

    /// A choice taken; one that takes a password sends the kept one, behind its owner, or asks for
    /// it to be typed: also when the kept one cannot be had (Face ID refused or failed).
    private func choose(_ choice: RequestDecision.Choice, in decision: RequestDecision) {
        guard choice.password else { return decide(choice, choice.answer) }
        let key = decision.passwordKey
        if decision.passwordRejected { RequestPasswords.keeper?.forget(key) }
        guard let keeper = RequestPasswords.keeper, keeper.has(key) else { return asking = choice }
        fetching = true
        Task {
            defer { fetching = false }
            guard let password = try? await keeper.password(key) else { return asking = choice }
            decide(choice, Self.answer(choice, password: password))
        }
    }

    private static func answer(_ choice: RequestDecision.Choice, password: String) -> JSONValue {
        ["choice": .string(choice.id), "password": .string(password)]
    }

    /// What is asked; its links open, as the sign-in page a machine asks you to approve.
    private func bold(_ text: String) -> some View {
        Text((try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text))
            .font(.system(size: Theme.readSize, weight: .semibold))
            .foregroundStyle(Color(Theme.t1))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 6)
    }

    /// The choices one to a line; the row's light reaches past the words, which line up with the
    /// question's. Under the last, what is written follows, with no line between.
    private func choices(@ViewBuilder _ lines: () -> some View) -> some View {
        VStack(spacing: 0) {
            lines()
        }
        .padding(.top, 8)
        .padding(.horizontal, -8)
    }
}

/// A choice: what comes before it, its words, and under them what it means in a line; a faint line
/// above all but the first, from the words on (the user found the full lines between low rows
/// abrupt, 2026-11-12). Marked while pressed and once chosen.
private struct ChoiceLine: View {
    enum Prefix {
        /// A question's choice of one, by its key: on the Mac its number chooses it.
        case number(Int)
        /// A question's choice of several: a box to tick.
        case box
        case icon(RequestDecision.Choice.Icon)
    }

    let label: String
    let detail: String
    let prefix: Prefix
    var warm = false
    let chosen: Bool
    /// One of several, taken on a click: an arrow under the pointer says so.
    let arrow: Bool
    /// The first has no line above it.
    let first: Bool
    let action: () -> Void
    @State private var hover = false

    /// A choice of one line is this high, one with what it means under it a little more: easy to
    /// hit, a finger's room on the phone (they were 38 and 42 and hard to hit, 2026-11-12).
    #if os(macOS)
    private static let height: CGFloat = 44
    private static let padding: CGFloat = 7
    #else
    private static let height: CGFloat = 52
    private static let padding: CGFloat = 9
    #endif
    /// Where the words start: past what comes before them.
    private static let words: CGFloat = 8 + 22 + 10

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                before.frame(width: 22, height: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(.orzenUI).foregroundStyle(Color(Theme.t1))
                    if !detail.isEmpty {
                        Text(detail).font(.orzenMeta).foregroundStyle(Color(warm ? Theme.warm : Theme.t3)).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, Self.padding)
            .padding(.horizontal, 8)
            .frame(minHeight: Self.height)
            .overlay(alignment: .trailing) {
                if arrow {
                    Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Color(Theme.t2))
                        .padding(.trailing, 12)
                        .opacity(hover || chosen ? 1 : 0)
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChoicePress(chosen: chosen, hover: hover))
        .overlay(alignment: .top) {
            if !first { Rectangle().fill(Color(Theme.rowLine)).frame(height: 0.5).padding(.leading, Self.words).padding(.trailing, 8) }
        }
        .onHover { hover = $0 }
        .animation(.easeOut(duration: 0.12), value: hover)
        .animation(.easeOut(duration: 0.12), value: chosen)
        .accessibilityLabel(detail.isEmpty ? label : label + String(localized: "，") + detail)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    @ViewBuilder private var before: some View {
        let ink = Color(warm ? Theme.warm : Theme.t2)
        switch prefix {
        case .number(let number):
            Text(verbatim: "\(number)").font(.system(size: Theme.metaSize - 1)).monospacedDigit().foregroundStyle(ink)
                .frame(width: 20, height: 20)
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color(Theme.t3).opacity(0.6), lineWidth: 0.5))
                .accessibilityHidden(true)
        case .box:
            ZStack {
                RoundedRectangle(cornerRadius: 3.5, style: .continuous).strokeBorder(Color(chosen ? Theme.t1 : Theme.t3), lineWidth: 1.2)
                if chosen { Image(systemName: "checkmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Color(Theme.t1)) }
            }
            .frame(width: 14, height: 14)
        case .icon(let icon):
            Group {
                if let symbol = icon.symbol { Image(systemName: symbol) } else { Color.clear }
            }
            .font(.system(size: Theme.metaSize, weight: .medium))
            .foregroundStyle(ink)
            .accessibilityHidden(true)
        }
    }
}

/// A choice's light: chosen, pressed, under the pointer, or none.
private struct ChoicePress: ButtonStyle {
    let chosen: Bool
    let hover: Bool

    func makeBody(configuration: Configuration) -> some View {
        let fill = chosen ? Theme.pick : configuration.isPressed ? Theme.sel : hover ? Theme.hover : nil
        configuration.label
            .background(fill.map { Color($0) } ?? .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

/// An extension's picture, as UCU's of the dialog it asks about: its height set, so the panel need
/// not be measured again when it comes. One that cannot be had (a dialog asking for a password
/// cannot be captured) says so in its place.
private struct RequestPicture: View {
    let picture: RequestDecision.Picture
    let host: HostModel?
    @State private var image: CGImage?
    @State private var missing = false

    #if os(macOS)
    private static let height: CGFloat = 180
    #else
    private static let height: CGFloat = 150
    #endif

    var body: some View {
        RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.code))
            .frame(height: Self.height)
            .overlay {
                if let image {
                    // Without its colors: the dialog's own blue button is not one to press here.
                    Image(decorative: image, scale: 2).resizable().scaledToFit().saturation(0).opacity(0.85).padding(6)
                } else if missing {
                    Text(String(localized: "无法截取这个对话框")).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                }
            }
            .task(id: picture) { await load() }
    }

    private func load() async {
        guard let host else { return }
        let reply: JSONValue? = try? await host.request(picture.method, picture.params)
        guard !Task.isCancelled else { return }
        guard let text = reply?["png"]?.string, let data = Data(base64Encoded: text),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let made = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return missing = true }
        image = made
    }
}

/// A file's change before it is made: its path, then up to 12 lines, added and removed tinted.
struct DiffPreview: View {
    var path: String
    var diff: String
    private static let shown = 12

    var body: some View {
        let lines = diff.split(separator: "\n", omittingEmptySubsequences: false)
        VStack(alignment: .leading, spacing: 0) {
            Text(path).font(.orzenMeta).foregroundStyle(Color(Theme.t2)).lineLimit(1).truncationMode(.middle)
                .padding(EdgeInsets(top: 8, leading: 12, bottom: 6, trailing: 12))
            ForEach(Array(lines.prefix(Self.shown).enumerated()), id: \.offset) { _, line in
                let changed = line.hasPrefix("+") || line.hasPrefix("-")
                // The mark quieter than the line it marks; the tint already says which it is.
                (Text(line.prefix(1)).foregroundStyle(Color(Theme.t3))
                    + Text(line.dropFirst()).foregroundStyle(Color(changed ? Theme.t1 : Theme.t2)))
                    .font(.orzenMono)
                    .lineLimit(1)
                    // A whole-point height, so the tints of adjacent lines meet without a seam.
                    .frame(maxWidth: .infinity, minHeight: Theme.codeLine, maxHeight: Theme.codeLine, alignment: .leading)
                    .padding(.horizontal, 12)
                    .background(line.hasPrefix("+") ? Color(Theme.added) : line.hasPrefix("-") ? Color(Theme.removed) : .clear)
            }
            if lines.count > Self.shown {
                Text("还有 \(lines.count - Self.shown) 行").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                    .padding(EdgeInsets(top: 4, leading: 12, bottom: 0, trailing: 12))
            }
        }
        .padding(.bottom, 8)
        .background(Color(Theme.code))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

/// A device's way of keeping the password an extension's request takes, behind its owner. A device
/// without one asks each time.
@MainActor
protocol PasswordKeeper {
    func has(_ key: String) -> Bool
    /// Asks for the owner; throws when they do not confirm.
    func password(_ key: String) async throws -> String
    func save(_ password: String, _ key: String)
    func forget(_ key: String)
}

@MainActor
enum RequestPasswords {
    static var keeper: PasswordKeeper?
}
