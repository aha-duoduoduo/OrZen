import Foundation
import OrZenKit

struct InstallCommand: Decodable, Sendable, Equatable {
    var id: String
    var command: String
    /// When it stops working, as the Host says it (`2026-11-30T10:00:00.000Z`).
    var expiresAt: String

    var expires: Date? {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return format.date(from: expiresAt)
    }
}

struct InstallStatus: Decodable, Sendable {
    var joined: InstalledMachine?
    var expired: Bool
    /// The Host it installed, once an app added it before this panel did.
    var added: String?
    /// It was taken out of the owner's devices before, and its number does not join again.
    var removed: Bool?
}

extension SettingsModel {
    func installCommand() async throws -> InstallCommand {
        guard let own = app.host(LocalHost.key) else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台 Mac 的 Host")) }
        return try await own.request("machines.install")
    }

    /// The name typed after the command was made: the machine takes it when the command runs.
    func nameInstall(_ command: InstallCommand, _ name: String) async {
        guard let own = app.host(LocalHost.key) else { return }
        let _: JSONValue? = try? await own.request("machines.install", ["id": .string(command.id), "name": .string(name)])
    }

    /// The command no longer works, and what it reported is not added.
    func cancelInstall(_ command: InstallCommand) async {
        guard let own = app.host(LocalHost.key) else { return }
        let _: JSONValue? = try? await own.request("machines.installCancel", ["id": .string(command.id)])
    }

    func tunnelOn() async -> Bool? {
        guard let own = app.host(LocalHost.key), let list: ExtensionsList = try? await own.request("extensions.list") else { return nil }
        guard let tunnel = list.extensions.first(where: { $0.name == "tunnel" }), tunnel.enabled else { return false }
        return tunnel.settings.first { $0.key == "enabled" }?.value?.bool != false
    }

    func openTunnel() async -> String? {
        guard let own = app.host(LocalHost.key) else { return String(localized: "没有连接到这台 Mac 的 Host") }
        do {
            let _: JSONValue = try await own.request("extensions.enable", ["name": .string("tunnel")])
            let _: JSONValue = try await own.request("extensions.configure", ["name": .string("tunnel"), "values": ["enabled": true]])
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    func completeInstall(_ command: InstallCommand, name: () -> String, step: @MainActor (String) -> Void) async -> String? {
        guard let own = app.host(LocalHost.key) else { return String(localized: "没有连接到这台 Mac 的 Host") }
        var joined: InstalledMachine?
        var added: String?
        while joined == nil, added == nil {
            try? await Task.sleep(for: .seconds(2))
            if Task.isCancelled { return nil }
            guard let status: InstallStatus = try? await own.request("machines.installStatus", ["id": .string(command.id)]) else { continue }
            if status.expired { return String(localized: "命令已过期，请重新生成") }
            if status.removed == true { return String(localized: "这台服务器以前被移除过，不能再加入") }
            joined = status.joined
            added = status.added
        }
        let given = name().trimmingCharacters(in: .whitespacesAndNewlines)
        if let joined {
            step(String(localized: "正在添加 \(given.isEmpty ? joined.name : given)…"))
            if let error = await addMachine(addresses: joined.routes.joined(separator: "\n"), token: joined.token) { return error }
        }
        let hostId = joined?.hostId ?? added
        guard !given.isEmpty, let record = app.machines.first(where: { $0.hostId == hostId }), given != record.name else { return nil }
        if let host = app.host(record.id) { for _ in 0..<30 where !host.isConnected { try? await Task.sleep(for: .seconds(1)) } }
        do {
            try await app.renameMachine(record.id, to: given)
            return nil
        } catch {
            return error.localizedDescription
        }
    }
}
