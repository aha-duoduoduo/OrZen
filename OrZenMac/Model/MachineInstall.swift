import Foundation
import OrZenKit

/// A one-line command that installs a Host on a new Linux server (docs/connection.md#添加服务器):
/// this Mac's Host gives it, the server reports back through the tunnel, and the host is added
/// here; it joins the owner's devices as it connects (`AppModel`).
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
    struct Joined: Decodable, Sendable {
        var hostId: String
        var name: String
        var routes: [String]
        var token: String
    }

    var joined: Joined?
    var expired: Bool
}

extension SettingsModel {
    /// A command for one new server, from this Mac's Host, which has the Host's source and a tunnel.
    func installCommand() async throws -> InstallCommand {
        guard let own = app.host(LocalHost.key) else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台 Mac 的 Host")) }
        return try await own.request("machines.install")
    }

    /// Whether this Mac's tunnel is on, started or not: its extension, and its own switch in it
    /// (“从外面连到这台机器”); nil when its Host does not say.
    func tunnelOn() async -> Bool? {
        guard let own = app.host(LocalHost.key), let list: ExtensionsList = try? await own.request("extensions.list") else { return nil }
        guard let tunnel = list.extensions.first(where: { $0.name == "tunnel" }), tunnel.enabled else { return false }
        return tunnel.settings.first { $0.key == "enabled" }?.value?.bool != false
    }

    /// Turns this Mac's tunnel on, both; why it could not, or nil.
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

    /// Waits for the host to report back, then adds it, and gives it `name` when one was typed by
    /// then. `step` says where it is; nil when it is done, else why it stopped. Ends with the task
    /// that runs it.
    func completeInstall(_ command: InstallCommand, name: () -> String, step: @MainActor (String) -> Void) async -> String? {
        guard let own = app.host(LocalHost.key) else { return String(localized: "没有连接到这台 Mac 的 Host") }
        var joined: InstallStatus.Joined?
        while joined == nil {
            try? await Task.sleep(for: .seconds(2))
            if Task.isCancelled { return nil }
            guard let status: InstallStatus = try? await own.request("machines.installStatus", ["id": .string(command.id)]) else { continue }
            if status.expired { return String(localized: "命令已过期，请重新生成") }
            joined = status.joined
        }
        guard let joined else { return nil }
        let given = name().trimmingCharacters(in: .whitespacesAndNewlines)
        step(String(localized: "正在添加 \(given.isEmpty ? joined.name : given)…"))
        if let error = await addMachine(addresses: joined.routes.joined(separator: "\n"), token: joined.token) { return error }
        guard !given.isEmpty, given != joined.name, let record = app.machines.first(where: { $0.hostId == joined.hostId }) else { return nil }
        // The name typed while it installed is the host's own from now on, once it answers.
        if let host = app.host(record.id) { for _ in 0..<30 where !host.isConnected { try? await Task.sleep(for: .seconds(1)) } }
        do {
            try await app.renameMachine(record.id, to: given)
            return nil
        } catch {
            return error.localizedDescription
        }
    }
}
