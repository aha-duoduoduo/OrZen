import Foundation

public struct RelaySource: Sendable, Equatable {
    public var name: String
    public var conversation: String?
    public var machine: String?

    public static func of(_ item: Item, turn: Turn?, senders: [String: String]) -> RelaySource? {
        of(from: item.data["from"], turn: turn, senders: senders)
    }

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

    static func extensionSource(_ name: String, turn: Turn?) -> RelaySource {
        switch name {
        case "automation":
            let why: String = switch turn?.continuation {
            case "host_restart": String(localized: "自动继续 · Host 重启后", bundle: .module)
            case "usage_limit": String(localized: "自动继续 · 额度恢复后", bundle: .module)
            case "background": String(localized: "Host 重启", bundle: .module)
            case "command": String(localized: "后台命令", bundle: .module)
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
