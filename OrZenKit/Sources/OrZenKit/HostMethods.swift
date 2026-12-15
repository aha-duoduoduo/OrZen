/// What this app asks of a Host, to tell a Host older than the app: one that offers some of a
/// group's methods (`conversation.*`, `files.*`) but not one the app uses. A group the Host does
/// not offer at all is an extension it does not run, not an old Host.
public enum HostMethods {
    public static let used: Set<String> = [
        "agents.commands", "agents.configure", "agents.list", "agents.models", "agents.setModels", "aside.ask", "attachments.hold", "checkpoints.diff", "checkpoints.restore", "checkpoints.startOver",
        "commands.recent", "conversation.archived", "conversation.delete", "conversation.fork", "conversation.history", "conversation.move", "conversation.open",
        "conversation.find", "conversation.inner", "conversation.media", "conversation.outline", "conversation.place", "conversation.prompts", "conversation.sections", "conversation.subagents",
        "conversation.rewind", "conversation.unwatch", "conversation.update", "conversation.watch",
        "delegate.cleanup", "delegate.merge", "delegate.stop", "delegate.tree",
        "devices.invite", "devices.list", "extensions.configure", "extensions.disable", "extensions.enable", "extensions.list",
        "files.folders", "files.read", "files.search",
        "harness-config.bundle", "harness-config.cloneSkill", "harness-config.list", "harness-config.read", "harness-config.remove", "harness-config.write", "agents.detect", "import.all", "import.candidates", "import.counts", "import.progress", "import.run", "import.selected", "import.selectedProgress", "item.get", "limits.get", "limits.queryResets", "limits.reset", "machine.info",
        "machines.enroll", "machines.handover", "machines.install", "machines.installStatus", "machines.revoke", "machines.state", "moves.transfer", "login.start",
        "pi-config.models", "pi-config.offered", "pi-config.renameProvider", "pi-config.setDefault", "pi-config.setModels",
        "agent-updates.install", "agent-updates.status", "message.send", "pi-config.list", "pi-config.read", "pi-config.remove", "pi-config.write", "preferences.change", "preferences.get", "preferences.set", "prompts.compare", "prompts.compose", "prompts.copyRules", "prompts.get", "prompts.machines", "prompts.releaseRules", "prompts.removeTemplate", "prompts.rules", "prompts.saveTemplate", "prompts.setHarness", "prompts.setRules", "project.delete",
        "queue.remove", "queue.resume", "relay.setRole", "relay.team", "relay.updateTask", "request.respond", "requests.list", "task.cancel", "titles.regenerate",
        "translate.batch", "translate.text", "tunnel.status", "turn.interrupt",
        "conversation.rewindPreview", "files.icon", "files.iconChecked", "files.keep", "files.write", "host.latest", "host.rename", "host.update", "host.updateStatus", "library.searchPage",
        "usage.conversations", "usage.day", "usage.summary", "webhooks.follow",
    ]

    /// The methods the app uses that this Host should have and does not, sorted.
    public static func missing(from offered: [String]) -> [String] {
        let have = Set(offered)
        let groups = Set(offered.map(group))
        return used.filter { !have.contains($0) && groups.contains(group($0)) }.sorted()
    }

    private static func group(_ method: String) -> String { String(method.prefix { $0 != "." }) }
}
