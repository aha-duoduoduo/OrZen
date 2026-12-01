# Contributing to OrZen

[简体中文](CONTRIBUTING.zh-CN.md)

Thank you for helping. OrZen is deliberately small and calm: some features are left out on purpose. Before you start on a new feature, open an issue to talk it over. Fixes, performance work and adapters for new agents are always welcome.

## Getting set up

- Xcode 26, [XcodeGen](https://github.com/yonaskolb/XcodeGen), Node.js 22.18 or later, Go.
- `cd Host && npm ci`, then use the scripts below. Each prints a few lines of outcome and keeps the whole output in a log, whose path it prints last.

| Check | Command |
|---|---|
| The Host's tests and type check | `scripts/test-host.sh` (a word from a file name narrows it: `scripts/test-host.sh limits`) |
| The shared Swift package | `scripts/test-kit.sh` |
| The tunnel (Go) | `scripts/test-tunnel.sh` |
| The Mac app builds | `scripts/build-mac.sh`; `scripts/dev-app.sh` builds and opens the test copy |
| Nothing personal in a tree | `scripts/check-public.py <folder>` |

The test copy has its own identity, so it runs beside an installed OrZen. To build with your own Apple developer team, first change `ORZEN_TEAM_ID` and `ORZEN_BUNDLE_ID` in [Config/identity.xcconfig](Config/identity.xcconfig) to yours; the app's name, folders and port are there too. To run a Host from this checkout instead of the one inside the app, use `Host/scripts/install-launch-agent.sh`.

Run the checks for what you changed. To test with real agents, `Host/scripts/*-e2e.ts` start a Host on a temporary port and data folder, apart from the one you use.

## How the code is laid out

[DETAILS.md](DETAILS.md) lists each folder and file and what it does. The whole of it:

```text
OrZen client (the Mac app)
   │  WebSocket: methods, events, attachments; a token per device
   ▼
OrZen Host, one per host (Node.js, SQLite)
  ├─ conversations, turns, branches, tasks: the Host owns them
  ├─ agent adapters: Claude Code (Agent SDK), Codex (app-server), Pi (RPC), ACP
  └─ extensions: handoff, subagents, teams, schedules, media, files, usage, …
```

In short:

- `Host/`: the service on each host. `src/contracts/` is what adapters and extensions may see; `src/agents/` holds one adapter per agent; `src/extensions/` the features; the kernel stays thin ([docs/host.md](docs/host.md), [docs/extensions.md](docs/extensions.md)).
- `OrZenMac/`: the Mac app. `OrZenShared/`: the app's models, layout and design. `OrZenKit/`: the protocol and connection, as a Swift package.
- `Tunnel/`: the encrypted tunnel between devices, built on Tailscale's libraries.

Some rules the code keeps:

- One file holds one job. A file past 700 lines is split by what it does.
- The Host's adapters and extensions depend only on `src/contracts/`; tests check this.
- One meaning has one icon, everywhere: the chosen ones are in `OrZenShared/Design/StepSymbols.swift` and `RequestMark.swift`.
- Interface text goes through the string catalog, Chinese and English.
- Look at what you change: for interface work, attach screenshots to the pull request.

## Pull requests

- Keep each pull request to one change, with a message that says what it does and why.
- Commit with your GitHub no-reply e-mail address (Settings › Emails › Keep my email addresses private).
- A merged pull request is carried into the next release with you as its author. You do not need to do anything for that.

## Licence

By contributing you agree that your contribution is under the [MIT License](LICENSE).
