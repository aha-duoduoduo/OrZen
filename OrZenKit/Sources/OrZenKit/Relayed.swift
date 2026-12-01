import Foundation

/// Where a message the user did not type came from, as its line says it (`docs/relayed-messages.md`):
/// another conversation, here or on another machine, a subagent or the one above it; the Host's
/// own continuing after a restart or a limit; a schedule; the task board handing out a task; any
/// other extension by its name. A message the user typed has none.
public struct RelaySource: Sendable, Equatable {
    public var name: String
    /// The conversation it came from, to open, and the machine that one is on.
    public var conversation: String?
    public var machine: String?

    /// `senders`: the conversations that sent messages here, by id, with their names; `turn`
    /// says why the automation sent one.
    public static func of(_ item: Item, turn: Turn?, senders: [String: String]) -> RelaySource? {
        of(from: item.data["from"], turn: turn, senders: senders)
    }

    /// `from`: who sent it, a message's or a queued turn's.
    public static func of(from: JSONValue?, turn: Turn?, senders: [String: String]) -> RelaySource? {
        switch from?["kind"]?.string {
        case "agent":
            guard let id = from?["conversationId"]?.string else { return nil }
            return RelaySource(name: senders[id] ?? String(localized: "另一个对话", bundle: .module), conversation: id, machine: from?["machine"]?.string)
        case "extension":
            return extensionSource(from?["name"]?.string ?? "", turn: turn)
        case "user":
            return from?["via"]?.string.map { extensionSource($0, turn: turn) }
        default:
            return nil
        }
    }

    /// An extension's message, by what it is: the automation's by why it came.
    static func extensionSource(_ name: String, turn: Turn?) -> RelaySource {
        switch name {
        case "automation":
            let why: String = switch turn?.continuation {
            case "host_restart": String(localized: "自动继续 · Host 重启后", bundle: .module)
            case "usage_limit": String(localized: "自动继续 · 额度恢复后", bundle: .module)
            case "background": String(localized: "Host 重启", bundle: .module)
            case "scheduled": String(localized: "定时消息", bundle: .module)
            default: String(localized: "自动继续", bundle: .module)
            }
            return RelaySource(name: why)
        case "relay":
            return RelaySource(name: String(localized: "任务板", bundle: .module))
        case "delegate":
            return RelaySource(name: String(localized: "子代理任务", bundle: .module))
        case "moves":
            return RelaySource(name: String(localized: "移动对话", bundle: .module))
        case "":
            return RelaySource(name: "OrZen")
        default:
            return RelaySource(name: name)
        }
    }
}
