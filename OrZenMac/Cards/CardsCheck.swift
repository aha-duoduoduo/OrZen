import AppKit
import OrZenKit

/// `-OrZenCardsCheck <folder>`: the app goes through its cards by itself, as `scripts/mac-cards-check.sh`
/// asks: shown on each of the conversations, put away and shown again, laid out and stacked. At each
/// step it writes what shows (`steps.json`: the cards, the front one first, the size each is drawn at
/// and whether it has a shadow) and waits for the script to take its picture, then quits.
@MainActor
enum CardsCheck {
    static func startIfRequested(app: AppModel, cards: CardStackController) {
        guard let folder = UserDefaults.standard.string(forKey: "OrZenCardsCheck") else { return }
        Task { await run(app: app, cards: cards, folder: URL(fileURLWithPath: folder)) }
    }

    private static var steps: [[String: Any]] = []

    private static func run(app: AppModel, cards: CardStackController, folder: URL) async {
        func pause(_ seconds: Double) async { try? await Task.sleep(for: .seconds(seconds)) }
        func step(_ name: String) async {
            // Until the cards lie still.
            var shown: [[String: Any]] = []
            for _ in 0..<40 {
                await pause(0.7)
                let now = (cards.deck?.cards ?? []).map(describe)
                defer { shown = now }
                if !shown.isEmpty, (now as NSArray).isEqual(to: shown) { break }
            }
            steps.append(["name": name, "tiled": cards.tiled, "size": [cards.slot(0).width, cards.slot(0).height], "cards": shown])
            // The script takes its picture and removes the file.
            let waiting = folder.appendingPathComponent("at")
            try? name.write(to: waiting, atomically: true, encoding: .utf8)
            for _ in 0..<600 where FileManager.default.fileExists(atPath: waiting.path) { await pause(0.1) }
        }
        func select(_ title: String) async -> Bool {
            for _ in 0..<100 {
                for host in app.hosts {
                    guard let found = host.conversations.values.first(where: { $0.title == title }) else { continue }
                    app.selection = .conversation(host: host.id, id: found.id)
                    await pause(1.5)
                    // As it starts, the app may still be putting back what it had open.
                    if app.current?.id == found.id, cards.deck != nil { return true }
                }
                await pause(0.2)
            }
            return false
        }
        var front: AsideController? { cards.deck?.cards.first?.content as? AsideController }

        if await select("没有旁问") {
            cards.toggle()
            await step("没有旁问时打开")
            cards.toggle()
        }
        if await select("卡片测试") {
            cards.toggle()
            await step("有旁问时打开")
            for round in 1...3 {
                cards.toggle()
                await pause(0.8)
                cards.toggle()
                await step("收起再打开 \(round)")
            }
            // The side question in front as they are put away, another card in front as they come back.
            cards.toggle()
            await pause(0.8)
            cards.showAgents()
            await step("收起再点开列表")
            cards.toggle()
            await pause(0.8)
            cards.toggle()
            await step("再打开回到上次的旁问")
            // Shown again before they are gone.
            cards.toggle()
            await pause(0.1)
            cards.showAgents()
            await step("没收完就点开列表")
            cards.setTiled(true)
            await step("平铺")
            let end = max(0, cards.tileLayout().height - cards.tileRoom.height)
            for part in 1...30 {
                cards.tileScroll = end * CGFloat(part) / 30
                cards.tile(animated: false)
                await pause(1.0 / 60)
            }
            await step("平铺到底")
            cards.setTiled(false)
            await step("回到叠放")
            cards.newAside()
            await step("新的旁问")
            cards.toggle()
            await pause(0.8)
            cards.toggle()
            await step("空旁问收起再打开")
            cards.newAside()
            front?.ask(quote: "写了没发的字")
            cards.toggle()
            await pause(0.8)
            cards.toggle()
            await step("写了字收起再打开")
        }
        if let data = try? JSONSerialization.data(withJSONObject: steps, options: [.prettyPrinted]) {
            try? data.write(to: folder.appendingPathComponent("steps.json"))
        }
        NSApp.terminate(nil)
    }

    /// A card as it is drawn now: the size its layer shows at, shrunk or grown by what moves it.
    private static func describe(_ card: Card) -> [String: Any] {
        let layer = card.view?.layer.map { $0.presentation() ?? $0 }
        let aside = (card.content as? AsideController)?.question
        return [
            "title": card.content.cardTitle,
            "kind": String(describing: card.place).components(separatedBy: "(")[0],
            "asked": aside?.asideId != nil,
            "draft": aside?.draft ?? "",
            "x": layer.map { Double($0.frame.minX) } ?? 0,
            "y": layer.map { Double($0.frame.minY) } ?? 0,
            "width": layer.map { Double(hypot($0.transform.m11, $0.transform.m12) * $0.bounds.width) } ?? 0,
            "height": layer.map { Double(hypot($0.transform.m21, $0.transform.m22) * $0.bounds.height) } ?? 0,
            "alpha": Double(card.view?.alphaValue ?? 0),
            "shadow": Double(layer?.shadowOpacity ?? 0)
        ]
    }
}
