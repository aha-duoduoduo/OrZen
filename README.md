<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Brand/orzen-mark-white.svg">
    <img src="Brand/orzen-mark-black.svg" width="84" alt="OrZen Logo">
  </picture>
</p>

<h1 align="center">OrZen</h1>

<p align="center">
  <b>A native coding agent workspace across hosts and agents, consistent on Mac and mobile.</b>
</p>

<p align="center">
  <a href="https://github.com/aha-duoduoduo/OrZen/releases/latest"><img src="https://img.shields.io/badge/download-OrZen.dmg-0A84FF" alt="Download OrZen.dmg"></a>
  <img src="https://img.shields.io/badge/macOS-26%2B-111111?logo=apple" alt="macOS 26+">
  <img src="https://img.shields.io/badge/Apple%20silicon-required-555555" alt="Apple silicon required">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2EA44F" alt="MIT License"></a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

OrZen brings Claude Code, Codex, Pi, Antigravity, and other ACP-compatible coding agents into one interface. Each host (Mac, Linux server, NAS) runs OrZen Host to store conversations, while Mac, iPhone, and iPad clients connect directly to all of them, so switching agents or picking up another device never interrupts your work.

<p align="center">
  <img src="docs/images/readme/en/hero-workspace.png" width="880" alt="OrZen Mac and iPhone workspace">
</p>

## One Interface, Multiple Hosts, Built for Remote Control

OrZen started from a simple goal: having the same agent experience everywhere, and being able to push real work forward smoothly from a phone.

I don't want a cluttered UI—any screen, feature, or visual element I consider pointless or distracting is either removed or never added in the first place.

On mobile, almost every interaction is designed natively around **gestures, swipes, and taps**, instead of wrapping a TUI and fighting it on a phone screen.

- **Every agent in one place, switch anytime**  
  Switch agents or models mid-conversation with context carried over automatically. Branches, rewinds, file restores, and project memory all stay intact.

- **All hosts in a single list**  
  Connect directly on LAN and over an encrypted tunnel when away, with MCP servers, Skills, and prompts synced across hosts.  
  To skip signing in and configuring Claude Code on every host, other hosts can **borrow the Claude Code already signed in on your Mac**—no duplicate install or setup required.

- **iPhone and iPad as primary clients**  
  Start or continue conversations across hosts, switch agents and models, send and receive photos, videos, and files, manage subagents and side questions, and approve plans or permissions from anywhere.  
  Paired with [UCU](https://github.com/aha-duoduoduo/UCU), you can even **respond remotely to macOS system permission and password prompts**—if you've ever come back to find an agent stuck on a permission dialog for an hour, you know exactly what I mean.

- **Act straight from Dynamic Island, Lock Screen, and notifications**  
  See which projects are running, how long they've been active, and whether anything needs you at a glance on the Dynamic Island and Lock Screen; allow or deny permission requests right from a notification or the Lock Screen without unlocking your phone or opening the app.

The iOS app is in a small TestFlight beta.

<p align="center">
  <img src="docs/images/readme/en/mobile-experience.png" width="880" alt="OrZen mobile experience: permission approval, cross-agent chat, and Dynamic Island">
</p>

## By Project, or by Conversation

- **Grouped by project**  
  Organize the list by project with all conversations under each project kept together, well suited for focusing on a single project and its team roles.

- **Sorted by conversation**  
  Order all conversations by recent activity so coordinators, pinned threads, and recent changes stand out immediately, well suited for juggling multiple tracks at once and a natural fit with Coordinator Mode.

<p align="center">
  <img src="docs/images/readme/en/list-modes.png" width="880" alt="Grouped by Project vs Sorted by Conversation across Mac and iPhone">
</p>

## Cross-Conversation Messaging & Coordinator Mode

When you're working on several related projects at once, letting their conversations talk directly removes the busywork of relaying context by hand.

Inside a single large project, opening too many conversations quickly makes **human attention** the bottleneck; cramming everything into one conversation leads to **model attention drift**, rapid context bloat, and frequent compaction.

OrZen's Coordinator Mode (similar to a Project mode) turns conversations themselves into collaborating units—one sentence organizes scattered threads into a team:

- **Direct messaging between conversations**  
  Any two conversations can message each other, wait for replies, or delegate subagents across agents, projects, and hosts—sharing project memory while automatically avoiding conflicting edits in the same repository.

- **One coordinator conversation to manage the project**  
  As a project grows, designate a coordinator conversation to oversee the whole project: it maintains the task board, assigns work to role conversations, adjusts models and reasoning effort by task difficulty, coordinates merges and releases, and decides when to add a new role or archive conversations that are no longer needed.

- **Automatic routing across projects**  
  Messages sent to another project automatically go through its coordinator when Coordinator Mode is active, keeping multi-project collaboration smooth.

For example:

> “Organize the conversations in this project into a team.”  
> “Send these API changes to the backend conversation and wait for it to finish before we integrate.”  
> “Ask the deployment project on the Linux host which version is running right now, and fix it together if there's an issue.”  
> “Switch the QA role to DeepSeek on Pi and set reasoning effort to Max.”

<p align="center">
  <img src="docs/images/readme/en/coordinator-mode.png" width="880" alt="OrZen Coordinator Mode: team roles, folded exchanges, and release summary">
</p>

## Configure and Control with Natural Language

Project icons, scheduled checks, conversation moves, and role handovers are all exposed to your agents—just ask in plain language.

- **Design and set project icons**  
  OrZen automatically detects icons already in your project; if none is found, ask an agent to generate a few concepts and apply your favorite directly as the project icon.

- **Set up scheduled checks and follow-ups**  
  Run recurring checks or follow up on builds and deployments later; quiet runs with nothing new fold away automatically, while anomalies notify you.

- **Move, hand over, and search conversations**  
  Start in a quick chat and turn it into a proper project folder once it matures; move a conversation intact to another host, hand off an overly long role conversation to a fresh thread, or search across every conversation on the host.

For example:

> “Design a few sidebar icons for this project and apply the one I pick.”  
> “Run a log audit every morning and check for any anomalies.”  
> “Move this chat into a new project folder under Documents.”

## Quick Start

Requires Apple silicon, macOS 26 or later, and at least one installed and signed-in coding agent ([Claude Code](https://docs.anthropic.com/claude-code), [Codex](https://github.com/openai/codex), [Pi](https://github.com/badlogic/pi-mono), Antigravity, or an [ACP](https://agentclientprotocol.com)-compatible agent).

1. Download and install **OrZen.dmg** from [Releases](https://github.com/aha-duoduoduo/OrZen/releases/latest). Opening it automatically deploys the bundled Host and discovers your installed agents and existing conversations.
2. Add more hosts or clients anytime with the install command or a one-time invite link.

If OrZen says it can’t read a folder, allow OrZen in System Settings → Privacy & Security → Files & Folders, then restart the Host in Terminal (this interrupts running tasks):

```bash
launchctl kickstart -k gui/$(id -u)/com.infinite-explorations.orzen-host
```

## Documentation

- [Directory Guide](DETAILS.md) · [Host & Protocol](docs/host.md) · [Extensions](docs/extensions.md)
- [Connections & Tunnel](docs/connection.md) · [Cross-Host Collaboration](docs/cross-machine-conversations.md) · [Subagents & Teams](docs/subagents.md)
- [Rewind & Branching](docs/branching.md) · [Rich Media](docs/rich-media.md) · [Mermaid Diagrams](docs/diagrams.md) · [Context Compaction](docs/compaction.md) · [Prompt Layers](docs/prompts.md) · [Voice Recognition Plugins](docs/voice-plugins.md)
- [App Architecture](docs/app-architecture.md) · [Bundled Host](docs/host-in-app.md) · [Hot Updates & Rollback](docs/host-updates.md)

## Development

Requires Xcode 26, [XcodeGen](https://github.com/yonaskolb/XcodeGen), Node.js 22.18+, and Go.

```bash
cd Host && npm ci && cd ..
scripts/test-host.sh
scripts/dev-app.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for more details.

## License

Code is licensed under the [MIT License](LICENSE). See [TRADEMARKS.md](TRADEMARKS.md) for name and logo usage.
