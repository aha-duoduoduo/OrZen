import AppKit
import OrZenKit

/// The models to choose from, under the composer and where a model could not be used: the agent
/// in use with its models, the other agents each in a submenu.
@MainActor
enum ModelMenu {
    /// `chosen` is the model in use, checked; `choose` gets the agent and the model picked.
    static func add(to menu: NSMenu, agents: [AgentInfo], current: AgentInfo?, chosen: String?,
                    choose: @escaping (_ agent: String, _ model: String?) -> Void) {
        let available = agents.filter(\.available)
        if let current, available.contains(where: { $0.id == current.id }) {
            menu.addItem(.header(current.name))
            addModels(of: current, chosen: chosen ?? current.defaultModel?.id, inUse: true, to: menu, choose: choose)
        }
        let others = available.filter { $0.id != current?.id }
        guard !others.isEmpty else { return }
        if menu.numberOfItems > 0 {
            menu.addItem(.separator())
            menu.addItem(.header(String(localized: "其他 Agent")))
        }
        for other in others {
            guard !other.models.isEmpty else {
                menu.addItem(ActionItem(other.name) { choose(other.id, nil) })
                continue
            }
            let item = NSMenuItem(title: other.name, action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            addModels(of: other, chosen: nil, inUse: false, to: submenu, choose: choose)
            item.submenu = submenu
            menu.addItem(item)
        }
    }

    /// An agent's newest model of each family; the versions before it wait in a submenu.
    private static func addModels(of agent: AgentInfo, chosen: String?, inUse: Bool, to menu: NSMenu,
                                  choose: @escaping (String, String?) -> Void) {
        guard !agent.models.isEmpty else {
            menu.addItem(ActionItem(agent.name, checked: inUse) { choose(agent.id, nil) })
            return
        }
        let (recent, older) = ComposerSettings.splitByVersion(agent.models, keeping: chosen)
        for model in recent {
            menu.addItem(ActionItem(model.displayName, checked: model.id == chosen) { choose(agent.id, model.id) })
        }
        guard !older.isEmpty else { return }
        let earlier = NSMenu()
        for model in older {
            earlier.addItem(ActionItem(model.displayName, checked: model.id == chosen) { choose(agent.id, model.id) })
        }
        let submenu = NSMenuItem(title: String(localized: "更早的模型"), action: nil, keyEquivalent: "")
        submenu.submenu = earlier
        menu.addItem(submenu)
    }
}
