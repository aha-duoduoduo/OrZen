<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Brand/orzen-mark-white.svg">
    <img src="Brand/orzen-mark-black.svg" width="84" alt="OrZen Logo">
  </picture>
</p>

<h1 align="center">OrZen</h1>

<p align="center">
  <b>Every Harness, every host, one workspace.</b>
</p>

<p align="center">
  <a href="https://github.com/aha-duoduoduo/OrZen/releases/latest"><img src="https://img.shields.io/badge/download-OrZen.dmg-0A84FF" alt="Download OrZen.dmg"></a>
  <img src="https://img.shields.io/badge/macOS-26%2B-111111?logo=apple" alt="macOS 26+">
  <img src="https://img.shields.io/badge/Apple%20silicon-required-555555" alt="Apple silicon required">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2EA44F" alt="MIT License"></a>
</p>

<p align="center">
  <a href="https://orzen.app">Website</a> · English · <a href="README.zh-CN.md">简体中文</a>
</p>

<br>

<h3 align="center">OrZen is an ADE I built for myself—at its core, no different from better ADEs out there</h3>

<p align="center">
  I just put my own take on using agents every day into it
</p>

<br>

<p align="center">
  <img src="docs/images/readme/en/hero-workspace.webp" width="880" alt="OrZen Mac and iPhone workspace">
</p>

<p align="center">
  <sub>Currently supports: Claude Code · Codex · Pi · Antigravity · OpenCode · DeepSeek Harness · <a href="https://agentclientprotocol.com">ACP</a></sub>
</p>

<br>

- **Multiple Harnesses and models together**: Use different Harnesses and models in one app, switch anytime, or let them work together.
- **A better mobile experience, maybe**: Native iOS app built around gestures, switching automatically to remote connections when you leave home, with live status and permission approvals right from the Dynamic Island and Lock Screen.
- **Connect multiple hosts fast**: Add Linux servers, Windows hosts (via WSL), or a NAS to OrZen with a single command.
- **Borrow Harnesses across hosts**: Install and configure any Harness once on one host, and use it across all your other hosts without installing it again.
- **Simpler messaging and Coordinator Mode**: Any conversation can find and talk directly to another across agents, projects, and hosts, or hand a large project over to a coordinator conversation.
- **Natural language first**: Give agents broader visibility and control so most configuration and conversation management (moving, archiving, switching models, and more) takes a single sentence.

## Why OrZen

- **A simpler interface**: I wasn't satisfied with the GUIs of most Harnesses. Most feel cluttered, bloated, and noisy; I just wanted an interface that keeps only what I care about.
- **Smooth performance**: Codex used to be my favorite ADE interface, until it got sluggish—whether switching conversations or scrolling through long threads.
- **Mobile experience**: On most ADEs, the mobile experience is a nightmare, starting from the moment you try to connect your phone to your computer.
- **Multiple hosts connected**: I have multiple hosts—Mac, Windows, Linux servers—and I want them to know about each other.
- **Direct conversation messaging**: I got tired of carrying context back and forth between conversations or repeating instructions for each one. I wanted them to coordinate on their own.

Mixing multiple Harnesses and models—along with Coordinator Mode, Project Mode, or Team Mode, whatever you call it—simply followed naturally from there.

## Contents

- [Quick Start](#quick-start)
- [Multiple Harnesses and Models](#multiple-harnesses-and-models)
- [Mobile and Remote Control](#mobile-and-remote-control)
- [Multiple Hosts and Borrowing](#multiple-hosts-and-borrowing)
- [Conversation Messaging and Coordinator Mode](#conversation-messaging-and-coordinator-mode)
- [Operate in Natural Language](#operate-in-natural-language)
- [Voice Input](#voice-input)
- [A Few Details](#a-few-details)
- [Documentation](#documentation) · [Development](#development) · [License](#license)

## Quick Start

### 0. You must have a Mac

Yes—OrZen is not a cross-platform ADE; the client apps only support Apple devices. You can run Host on other operating systems, of course, but everything starts from a Mac.

### 1. Make sure your Harnesses have their CLIs installed

OrZen works through each Harness's **command-line interface** (CLI), **not its desktop app**. If you only installed the desktop apps for Codex, Antigravity, Claude, OpenCode, or DeepSeek, OrZen cannot invoke them—install and sign in to the CLIs you want in Terminal first.

### 2. Install the Mac App

Requires **Apple silicon** and **macOS 26 or later**. Download **OrZen.dmg** from [Releases](https://github.com/aha-duoduoduo/OrZen/releases/latest), drag it into Applications, and open it.

### 3. First Launch

1. **Create or join your device network**: On first launch, OrZen asks "Is this your first device?" Choose "This is my first device" the first time.

   If you have another Mac, installing OrZen there recognizes your existing setup automatically (both Macs need the same Apple ID with iCloud Keychain turned on). With a different Apple ID, generate an invite link in Settings on your first Mac.

2. **Discover installed Harnesses and optional UCU**: OrZen automatically detects installed Harnesses on your Mac. If a desktop app is installed without its CLI, OrZen lists the install and login commands for you, or you can install and sign in manually.

   You can also optionally install [UCU](https://github.com/aha-duoduoduo/UCU)—a Computer Use tool deeply integrated with OrZen that lets agents from any Harness operate your Mac faster and with fewer tokens, and routes macOS permission and password dialogs into OrZen for remote handling. Yes, you can approve a Mac permission prompt or enter your password right from your phone.

3. **Import existing conversations**: Choose "Import" to bring existing sessions from your other Harnesses into OrZen in the background and keep working.

   You can also choose "Skip" and import selectively later under Settings › Extensions › Import Existing Sessions.

### 4. Add More Hosts and Clients

- **iPhone and iPad**: Install and open—no manual pairing or connection setup needed.

  Mobile clients also pair and connect automatically via iCloud Keychain. If your iPhone or iPad uses a different Apple ID from your Mac, go to Settings › Devices & Connections on Mac, click "Invite" next to "Add Client", and scan the QR code.

- **Linux servers and Windows (WSL)**: On Mac, go to Settings › Devices & Connections › Add Host, select "New Server", and copy the one-line command to run on the target host.

  The command installs Host, sets up the tunnel, and connects back to your Mac automatically with no manual configuration.

If Mac says OrZen doesn't have permission to read a folder, allow OrZen in System Settings › Privacy & Security › Files & Folders, then restart Host in Terminal (running tasks will be interrupted):

```bash
launchctl kickstart -k gui/$(id -u)/com.infinite-explorations.orzen-host
```

## Multiple Harnesses and Models

- **Keep context when switching**: Switch to another model on another Harness mid-conversation and seamlessly carry over the prior context.
- **Branching, rewind, and project memory**: Managed by OrZen Host rather than tied to any single Harness. Every conversation in a project shares the same project memory.
- **Unified configuration**: Manage MCP servers, Skills, and global prompts across Harnesses in Settings, synced to your other hosts automatically.

## Mobile and Remote Control

iPhone and iPad clients share conversation capabilities with Mac: start conversations, switch Harnesses and models, send photos, videos, and files, view subagents and side questions, answer prompts, and approve plans—all from mobile.

- **Touch-first interaction**: Lists, composer, model picker, and cards are designed around swipes and taps, rather than shrinking a desktop interface or terminal onto a phone screen.
- **Dynamic Island, Lock Screen, and notifications**: See active projects, elapsed time, and pending requests on the Dynamic Island and Lock Screen; allow or deny permission requests right from the Lock Screen or notifications.
- **Handle Mac system dialogs remotely**: With [UCU](https://github.com/aha-duoduoduo/UCU), macOS authorization and password prompts appear as request cards in OrZen, so you can approve them away from your desk or fill in your password after Face ID confirmation.
- **Automatic connection switching**: Switches automatically between encrypted LAN direct connection and an encrypted remote tunnel (Tailcat), with no registration or configuration required.

<p align="center">
  <a href="https://orzen.app/#get"><img src="docs/images/readme/en/testflight-badge.svg" height="44" alt="Join TestFlight"></a>
</p>

## Multiple Hosts and Borrowing

- **Add a host with one command**: Generate an install command in Mac Settings and run it on the target host to install Host, establish the tunnel, and join your device network automatically.
- **Borrow Harnesses across hosts**: Once any Harness is installed and signed in on one host, other hosts without it can borrow its login and quota. File access, command execution, project memory, and each host's MCP servers and Skills still run locally on the host doing the work.
- **Move conversations across hosts**: Move a conversation—along with its history, sub-conversations, and attachments—intact to a project folder on another host and keep going.

## Conversation Messaging and Coordinator Mode

<p align="center">
  <img src="docs/images/readme/en/coordinator-mode.webp" width="880" alt="OrZen Coordinator Mode: team roles, folded exchanges, and release summary">
</p>

Handling an entire project in one conversation bloats context and triggers repeated compaction; opening many separate conversations leaves you relaying context back and forth between them.

OrZen enables Coordinator Mode (team/project mode) through direct messaging between any conversations:

- **Direct conversation messaging**: Any two conversations can find each other, send messages, wait for replies, and pass files across agents, projects, and hosts, or delegate subtasks to other Harnesses and models on the same host.
- **Coordinator conversation**: Designate one coordinator conversation in a project to maintain a shared task board, assign work to role conversations, adjust member models and reasoning effort by task difficulty, schedule merges and releases, and hand over a role to a fresh conversation when its context grows too long. Most of the time, you only need to talk to the coordinator.
- **Avoid repository conflicts**: When multiple conversations edit the same repository at the same time, each works in its own worktree and branch, queuing before merging. Messages sent to another project automatically route through its coordinator if it has one.

Examples:

> “Organize the conversations in this project into a team.”  
> “Send these API changes to the backend conversation and wait for it to finish before we integrate.”  
> “Ask the deployment project on the Linux host which version is running right now, and fix it together if there's an issue.”  
> “Switch the QA role to a model on Pi and set reasoning effort to Max.”

## Operate in Natural Language

OrZen exposes scheduled tasks, project icons, conversation moves, quota rules, search, and organization as built-in tools for agents—just ask in conversation:

| Need | Example |
|---|---|
| Scheduled checks | “Check last night's logs every morning at 9 and let me know if anything looks off.” |
| Follow-up later | “Check in half an hour whether the build and deploy finished.” |
| Design a project icon | “Design a few icons for this project so I can pick one.” |
| Turn a quick chat into a project | “Move this chat into a new `trip-planner` folder under Documents and continue there.” |
| Quota fallback rules | “If Claude runs out of quota in this conversation, switch to Codex automatically and switch back once it resets.” |
| Check quotas and usage | “How much quota is left across providers? How much did each conversation in this project spend today?” |
| Hand over a long conversation | “This role's context is getting too long—summarize and hand it over to a fresh conversation.” |
| Find past conversations | “Find the conversation from last month where I manually approved the login flow.” |
| Organize conversations in bulk | “Tidy up the projects and conversations on this host, archive duplicates, and show me a report first.” |

## Voice Input

Built-in voice input is available on Mac, iPhone, and iPad, with recognition running directly on the client rather than going through Host. Press and hold the composer to speak, release to insert text, or turn on "Send immediately after speaking" in Settings; press `Esc` on Mac to cancel, or slide your finger away on iPhone until the composer turns red and release.

Each device selects its recognition method independently:

- **Built-in (default)**: Uses Apple's local speech recognition—no setup required, works offline.
- **OpenAI-compatible API**: Enter an endpoint URL and API key to connect any OpenAI-compatible speech service.
- **Custom recognition services**: Import a script to connect streaming cloud recognition or run offline models locally with the built-in ONNX runner; import from a local file or link, and update directly in Settings.

See [Voice Input & Custom Recognition Services](docs/voice-plugins.md) for the script interface, and [Voice-Plugin-Demo](https://github.com/ohoduoduoduo/Voice-Plugin-Demo) for example scripts.

## A Few Details

- **Interrupt and queue**: Sending a message while a conversation is running merges it into the current turn at a safe point without interrupting active work; press `⌘↩` on Mac or long-press the send button on mobile to queue it for after the current turn finishes.
- **Materials and local translation**: Adjust glass translucency for the conversation body, sidebar, and cards in light and dark appearances under Settings › General › Materials. Optional local translation extensions are included under `Plugins/` in the repository to translate English replies and thinking inline into Chinese.

## Documentation

- **Overview & Architecture**: [Directory Guide](DETAILS.md) · [Host & Protocol](docs/host.md) · [App Architecture & Performance](docs/app-architecture.md) · [Brand & Icons](docs/brand.md)
- **Agents & Extensions**: [Agent Adapters](docs/agents.md) · [Built-in Extensions](docs/host-extensions.md) · [Writing Extensions](docs/extensions.md) · [Host Languages](docs/host-language.md)
- **Connections & Collaboration**: [Connections & Tunnel](docs/connection.md) · [Cross-Host Collaboration & Migration](docs/cross-machine-conversations.md) · [Subagents & Delegation](docs/subagents.md) · [Relayed Messages](docs/relayed-messages.md) · [Conversation Organization](docs/conversation-organization.md)
- **Conversations & Media**: [Rewind, Branching & Snapshots](docs/branching.md) · [Context Compaction](docs/compaction.md) · [Prompt Layers & Sync](docs/prompts.md) · [Quotas & Rules](docs/limits.md) · [Rich Media](docs/rich-media.md) · [Mermaid Diagrams](docs/diagrams.md) · [Voice Input & Custom Recognition Services](docs/voice-plugins.md)
- **Deployment & Updates**: [Bundled Host in Mac App](docs/host-in-app.md) · [Host Hot Updates & Rollback](docs/host-updates.md)

## Development

Requires Xcode 26, [XcodeGen](https://github.com/yonaskolb/XcodeGen), Node.js 22.18+, and Go.

```bash
cd Host && npm ci && cd ..
scripts/test-host.sh
scripts/dev-app.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for more details.

## License

Code is licensed under the [MIT License](LICENSE). `Tunnel/tailcat/` is [Tailcat](https://github.com/tailscale/tailcat) by Tailscale, under its own [BSD 3-Clause License](Tunnel/tailcat/LICENSE). See [TRADEMARKS.md](TRADEMARKS.md) for name and logo usage.
