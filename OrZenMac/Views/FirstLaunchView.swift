import AppKit
import SwiftUI

/// The first start's window: small, fixed, on the settings window's material, with no buttons of
/// its own. It closes on 开始 and the main window opens.
@MainActor
final class FirstLaunchWindowController: NSWindowController {
    init(model: FirstLaunch, done: @escaping () -> Void) {
        let size = FirstLaunchView.size
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isOpaque = false
        window.backgroundColor = .clear
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] { window.standardWindowButton(button)?.isHidden = true }
        let ground = MaterialView(.settings)
        ground.frame = NSRect(origin: .zero, size: size)
        let hosting = NSHostingView(rootView: FirstLaunchView(model: model, done: done))
        hosting.safeAreaRegions = []
        ground.contentView = hosting
        window.contentView = ground
        window.center()
        super.init(window: window)
    }
    required init?(coder: NSCoder) { fatalError() }
}

/// The steps in one place: the mark plays the opening in the middle, then rises to the top while
/// the agents found come in under it; asked about importing, they stay where they are and the
/// question and each one's count come in around them; at the end the mark comes back down over 开始.
struct FirstLaunchView: View {
    static let size = CGSize(width: 620, height: 420)
    var model: FirstLaunch
    var done: () -> Void

    private var step: FirstLaunch.Step { model.step }
    private var listing: Bool { step == .found || step == .importing }

    /// The opening has started; only a test holds it back (`-OrZenFirstLaunchDelay <seconds>`, for
    /// a recording that takes a moment to start).
    @State private var playing = false
    @State private var setupHelp = false

    var body: some View {
        ZStack(alignment: .top) {
            if playing { mark }
            // In once the mark has gone up, out at once.
            if listing { agents.transition(.asymmetric(insertion: .opacity.animation(.easeOut(duration: 0.5).delay(0.55)), removal: .opacity.animation(.easeOut(duration: 0.18)))) }
            if case .failed(let reason) = step { failure(reason).transition(.opacity) }
            if step == .owner { owner.transition(.opacity) }
            if step == .joining { joining.transition(.opacity) }
            if step == .setup { setup.transition(.opacity) }
            footer
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .animation(.easeInOut(duration: 0.5), value: step)
        .task {
            #if ORZEN_TEST_HOOKS
            let delay = UserDefaults.standard.double(forKey: "OrZenFirstLaunchDelay")
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            #endif
            playing = true
            await model.begin()
        }
    }

    // MARK: The mark

    /// In the middle while it opens, small at the top while the agents show, back over 开始.
    private var mark: some View {
        let place: (size: CGFloat, y: CGFloat) = switch step {
        case .opening: (96, 210)
        case .failed, .owner, .joining, .setup, .found, .importing: (26, 57)
        case .done: (56, 160)
        }
        return GapLight(waiting: step == .opening)
            .frame(width: place.size, height: place.size)
            .position(x: Self.size.width / 2, y: place.y)
            .opacity(isFailed ? 0.35 : 1)
            .animation(.easeInOut(duration: 0.8), value: step)
    }

    private var isFailed: Bool { if case .failed = step { true } else { false } }

    // MARK: The agents

    private var agents: some View {
        ZStack(alignment: .top) {
            if model.agents.isEmpty {
                Text("似乎没有安装任何 Harness")
                    .font(.system(size: 15)).foregroundStyle(Color(Theme.t2))
                    .padding(.top, 178)
            } else {
                ZStack {
                    Text("在这台 Mac 上找到").opacity(step == .found ? 1 : 0)
                    Text("导入已有对话").opacity(step == .importing ? 1 : 0)
                }
                .font(.system(size: 17)).foregroundStyle(Color(Theme.t1))
                .padding(.top, 112)
                HStack(alignment: .top, spacing: Self.tileGap) {
                    ForEach(model.agents) { agent in tile(agent) }
                    // Out of the row once importing, so the agents stay in the middle.
                    if model.ucuInstalled, step == .found {
                        Group {
                            Rectangle().fill(Color(Theme.line)).frame(width: 1, height: 58).padding(.horizontal, Self.dividerGap)
                            ucuTile
                        }
                        .transition(.opacity)
                    }
                }
                .padding(.top, 160)
            }
            if !model.ucuInstalled {
                ucuOffer.padding(.top, 276).opacity(step == .found ? 1 : 0).allowsHitTesting(step == .found)
            }
        }
        .frame(width: Self.size.width, height: Self.size.height, alignment: .top)
    }

    private static let tileGap: CGFloat = 6
    private static let dividerGap: CGFloat = 10

    /// 104 wide each, narrower when more are found than the window holds.
    private var tileWidth: CGFloat {
        let count = model.agents.count + (model.ucuInstalled ? 1 : 0)
        let room = Self.size.width - 40 - (model.ucuInstalled ? 1 + Self.dividerGap * 2 : 0) - Self.tileGap * CGFloat(max(count - 1, 0))
        return min(104, room / CGFloat(max(count, 1)))
    }

    private func tile(_ agent: FirstLaunch.Agent) -> some View {
        let signedOut = agent.signedIn == false
        let count = model.counts?[agent.id]
        let unreadable = model.unreadable[agent.id]
        return VStack(spacing: 10) {
            Image(nsImage: HarnessIcon.image(agent: agent.id, size: 26, color: signedOut ? Theme.t3 : Theme.t1))
            Text(agent.name).font(.system(size: 13)).foregroundStyle(Color(signedOut ? Theme.t3 : Theme.t2)).lineLimit(1).minimumScaleFactor(0.8)
            ZStack {
                Text("未登录").opacity(signedOut && step == .found ? 1 : 0)
                Text(unreadable != nil ? String(localized: "读取失败") : count.map { "\($0)" } ?? " ").monospacedDigit()
                    .foregroundStyle(Color(unreadable != nil ? Theme.fail : Theme.faint))
                    .help(unreadable ?? "")
                    .opacity(step == .importing ? 1 : 0)
            }
            .font(.system(size: 12)).foregroundStyle(Color(Theme.faint))
            .padding(.top, -6)
        }
        .frame(width: tileWidth)
    }

    private var ucuTile: some View {
        VStack(spacing: 10) {
            UCUMark().stroke(Color(Theme.t1), style: StrokeStyle(lineWidth: 2.1, lineJoin: .round)).frame(width: 26, height: 26)
            Text(verbatim: "UCU").font(.system(size: 13)).foregroundStyle(Color(Theme.t2))
        }
        .frame(width: tileWidth)
    }

    /// Install UCU, on at first; its page beside it when the identity has one.
    private var ucuOffer: some View {
        @Bindable var model = model
        return HStack(spacing: 8) {
            Toggle(isOn: $model.installUCU) {
                Text("安装 UCU — 更适合 OrZen 的 Computer Use").font(.system(size: 12)).foregroundStyle(Color(Theme.t3))
            }
            .toggleStyle(CheckToggleStyle())
            if let page = Identity.ucuPage {
                Link(destination: page) {
                    Text("了解 ↗").font(.system(size: 12)).foregroundStyle(Color(Theme.t2))
                }
            }
        }
    }

    // MARK: The owner

    /// No owner's key here: this Mac is the owner's first, or joins the others by an invitation.
    private var owner: some View {
        VStack(spacing: 10) {
            Text("这是你的第一台设备吗？").font(.system(size: 17)).foregroundStyle(Color(Theme.t1))
            Text("已经在别的设备上用 OrZen 的话，用那台设备的邀请加入。")
                .font(.system(size: 12)).foregroundStyle(Color(Theme.t3)).multilineTextAlignment(.center)
        }
        .frame(width: 460)
        .padding(.top, 150)
    }

    /// The invitation link, pasted here or opened from AirDrop or Messages.
    private var joining: some View {
        @Bindable var model = model
        return VStack(spacing: 14) {
            Text("用已有设备的邀请加入").font(.system(size: 17)).foregroundStyle(Color(Theme.t1))
            TextField("", text: $model.invitation)
                .textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(Color(Theme.t1))
                .inputBox(String(localized: "粘贴邀请链接"), empty: model.invitation.isEmpty)
                .frame(width: 400)
                .onSubmit { model.join() }
                .disabled(model.taking)
            ZStack {
                Text("在已有设备的设置里点“添加客户端”，获取邀请链接，有效期 10 分钟。").foregroundStyle(Color(Theme.t3)).opacity(model.joinFailure == nil && !model.taking ? 1 : 0)
                if let failure = model.joinFailure { Text(failure).foregroundStyle(Color(Theme.fail)) }
                if model.taking { ProgressView().controlSize(.small) }
            }
            // Two lines' room: the English takes two.
            .font(.system(size: 12)).multilineTextAlignment(.center).frame(width: 460, height: 34, alignment: .top)
        }
        .padding(.top, 128)
    }

    // MARK: The CLIs

    /// For each Harness whose desktop app is here without its CLI, the command left to run, each
    /// done as soon as it is.
    private var setup: some View {
        let space = Self.setupSpace(rows: model.settingUp.count, open: setupHelp)
        return VStack(spacing: 0) {
            Text(HarnessSetupHelp.title).font(.system(size: 17)).foregroundStyle(Color(Theme.t1))
            HarnessSetupHelp.Button(open: $setupHelp).padding(.top, space.title)
            HarnessSetupHelp.Words(open: setupHelp, alignment: .center).frame(width: 572).padding(.top, setupHelp ? space.title : 0)
            VStack(spacing: space.gap) {
                ForEach(model.settingUp) { agent in
                    HarnessSetupRow(agent: agent.id, name: agent.name, setup: agent.setup, height: space.row)
                }
            }
            // Room for the longest command whole beside the names (`HarnessSetupRow`).
            .frame(width: 572)
            .padding(.top, space.head)
        }
        .animation(HarnessSetupHelp.motion, value: setupHelp)
        .padding(.top, space.top)
    }

    /// The title stays where it is under the mark however many rows there are, and what is left
    /// goes over 继续; the rows are looser the fewer they are. Only five with the words open take
    /// the title up, so a name's two lines stay apart from the next (checked in the test copy: 18
    /// points left over 继续, which starts at 352).
    private static func setupSpace(rows: Int, open: Bool) -> (top: CGFloat, title: CGFloat, head: CGFloat, row: CGFloat, gap: CGFloat) {
        switch rows {
        case ...2: (88, 8, 30, 36, 14)
        case 3: (88, 8, 26, 36, 12)
        case 4: (88, 8, 18, 32, 8)
        default: open ? (78, 3, 10, 30, 8) : (88, 8, 12, 30, 8)
        }
    }

    // MARK: A Host that did not start

    private func failure(_ reason: String) -> some View {
        VStack(spacing: 8) {
            Text("这台 Mac 的 Host 没有启动").font(.system(size: 15)).foregroundStyle(Color(Theme.fail))
            Text(reason).font(.system(size: 12)).foregroundStyle(Color(Theme.faint)).multilineTextAlignment(.center)
        }
        .frame(width: 480)
        .padding(.top, 176)
    }

    // MARK: The buttons

    @ViewBuilder private var footer: some View {
        VStack(spacing: 0) {
            Spacer()
            ZStack {
                button(String(localized: "继续"), shows: step == .found) { model.goOn() }
                button(String(localized: "继续"), shows: step == .setup) { model.setupOver() }
                HStack(spacing: 10) {
                    button(String(localized: "跳过"), style: .soft, width: 96, shows: step == .importing) { model.skipImport() }
                    button(String(localized: "导入"), width: 96, shows: step == .importing) { model.importAll() }
                }
                button(String(localized: "重试"), shows: isFailed) { Task { await model.begin() } }
                HStack(spacing: 10) {
                    button(String(localized: "用已有设备的邀请加入"), style: .soft, width: 200, shows: step == .owner) { model.askInvitation() }
                    button(String(localized: "这是第一台设备"), width: 200, shows: step == .owner) { model.firstDevice() }
                }
                HStack(spacing: 10) {
                    button(String(localized: "返回"), style: .soft, width: 96, shows: step == .joining, cancels: true) { model.backToOwner() }
                    // Unavailable until a link is pasted, never hidden: 返回 keeps its place.
                    button(String(localized: "加入"), width: 96, shows: step == .joining) { model.join() }
                        .disabled(model.invitation.isEmpty || model.taking)
                }
            }
            .padding(.bottom, 40)
        }
        .frame(width: Self.size.width, height: Self.size.height)
        if step == .done {
            VStack(spacing: 0) {
                button(String(localized: "开始"), shows: true) {
                    model.finish()
                    done()
                }
                if model.importing { importProgress.padding(.top, 22).transition(.opacity) }
                if let failure = model.importFailure {
                    VStack(spacing: 8) {
                        Text(failure).font(.system(size: 12)).foregroundStyle(Color(Theme.fail)).multilineTextAlignment(.center)
                        CardButton(title: String(localized: "重试"), style: .soft, small: true) { model.importAll() }
                    }
                    .frame(width: 420)
                    .padding(.top, 22)
                }
            }
            .padding(.top, 236)
            .transition(.opacity.animation(.easeOut(duration: 0.4).delay(0.5)))
        }
    }

    /// `cancels`: Escape presses it.
    private func button(_ title: String, style: CardButton.Style = .solid, width: CGFloat = 112, shows: Bool, cancels: Bool = false, action: @escaping () -> Void) -> some View {
        CardButton(title: title, style: style, wide: true, shortcut: !shows ? nil : cancels ? .cancelAction : style == .solid ? .defaultAction : nil, action: action)
            .frame(width: width)
            .opacity(shows ? 1 : 0)
            // One goes before the next comes, so they never show over each other; 继续 comes in with
            // the agents, once the mark has gone up.
            .animation(shows ? .easeOut(duration: 0.35).delay(step == .found ? 0.55 : 0.15) : .easeOut(duration: 0.15), value: shows)
            .allowsHitTesting(shows)
    }

    /// The import of everything going on behind: a thin line and how many of how many.
    private var importProgress: some View {
        let progress = model.progress
        let done = progress?.done ?? 0, total = progress?.total ?? 0
        let missed = (progress?.failed.count ?? 0) + (progress?.unlisted.count ?? 0)
        return VStack(spacing: 8) {
            ZStack(alignment: .leading) {
                Capsule().fill(Color(Theme.sel))
                Capsule().fill(Color(Theme.t3)).frame(width: total > 0 ? 120 * CGFloat(done) / CGFloat(total) : 0)
            }
            .frame(width: 120, height: 2)
            // Counted first: the words come in with the numbers, not one line over another.
            Group {
                if let progress, !progress.running, missed > 0 {
                    // Kept said: those can be tried again in the settings.
                    Text(String(localized: "导入了 \(progress.imported) 个，\(missed) 个没有成功，可在设置的“导入旧会话”里重试"))
                        .foregroundStyle(Color(Theme.fail))
                } else {
                    Text(String(localized: "导入 \(done) / \(total)")).foregroundStyle(Color(Theme.faint)).opacity(total > 0 ? 1 : 0)
                }
            }
            .font(.system(size: 12)).monospacedDigit().multilineTextAlignment(.center).frame(width: 420)
        }
        .animation(.easeOut(duration: 0.3), value: done)
    }
}

/// UCU's pointer as its icon draws it, in outline, for the row of what was found.
private struct UCUMark: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 100
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: rect.minX + x * s, y: rect.minY + y * s) }
        var path = Path()
        path.move(to: p(30, 27))
        path.addLine(to: p(72, 41))
        path.addQuadCurve(to: p(72, 49), control: p(80, 44))
        path.addLine(to: p(60, 55))
        path.addQuadCurve(to: p(52, 63), control: p(55, 57))
        path.addLine(to: p(46, 76))
        path.addQuadCurve(to: p(37, 74), control: p(41, 84))
        path.addLine(to: p(24, 35))
        path.addQuadCurve(to: p(30, 27), control: p(21, 25))
        path.closeSubpath()
        return path
    }
}
