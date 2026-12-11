import { randomBytes, randomUUID } from 'node:crypto';
import { HostError } from '../../contracts/errors.ts';
import { identity } from '../../identity.ts';

export const INSTALL_SCRIPT_PATH = '/v2/install/script';
export const INSTALL_JOINED_PATH = '/v2/install/joined';
/// The official Tailcat release a new machine reaches this one with, before it has a Host: it
/// speaks to this machine's tunnel as the Host's own tunnel program does.
const TAILCAT = '0.7.0';
/// How long a command can wait before it is run, and for one machine only.
const TICKET_MS = 30 * 60_000;
const TAILCAT_ROUTE = 'tailcat://tunnel/';
/// The port this machine's Host answers on inside its tunnel, whatever it listens on (Tunnel/serve.go).
const TUNNEL_HOST_PORT = 8765;

/// What a new machine reports once its Host runs: how this machine's app adds and enrolls it.
export interface Joined {
  hostId: string;
  name: string;
  routes: string[];
  /// The new Host's owner token, over the tunnel: the app keeps it as it keeps any machine's.
  token: string;
}

interface Ticket {
  id: string;
  secret: string;
  name: string | null;
  port: number;
  expires: number;
  joined: Joined | null;
}

export interface InstallOptions {
  /// This Host's routes; the tunnel's is the one a new machine can reach.
  routes: () => string[];
  /// This Host's name as it is now: the new one runs its Claude Code here when this Host has it.
  name: () => string;
  claudeHere: () => boolean;
  /// This machine's tunnel relay, which the new one uses too: both meet at the same place.
  relay: () => string;
  /// The Host's source, which the new machine installs.
  source: string | null;
}

/// One-line installs of a Host on a new server (docs/connection.md#添加服务器): the owner asks for
/// a command; on the server it fetches Tailcat, reaches this Host through its tunnel, takes the
/// install script and the Host from here, installs it as a service and reports back; the app that
/// asked adds the new machine and enrolls it.
export class Installs {
  #options: InstallOptions;
  #tickets = new Map<string, Ticket>();

  constructor(options: InstallOptions) {
    this.#options = options;
  }

  /// A command for one new machine, valid for half an hour.
  prepare(name: unknown): { id: string; command: string; expiresAt: string } {
    if (!this.#options.source) throw new HostError('unsupported', '这台主机没有 Host 的源码，不能给新服务器安装');
    const route = this.#options.routes().find(route => route.startsWith(TAILCAT_ROUTE));
    if (!route) throw new HostError('unsupported', '这台主机的隧道没有启动');
    this.#sweep();
    const ticket: Ticket = {
      id: randomUUID(), secret: randomBytes(24).toString('base64url'),
      name: typeof name === 'string' && /^[\w.-]{1,40}$/.test(name.trim()) ? name.trim() : null,
      port: 40_000 + randomBytes(2).readUInt16BE() % 20_000, expires: Date.now() + TICKET_MS, joined: null
    };
    this.#tickets.set(ticket.secret, ticket);
    const local = `http://127.0.0.1:${ticket.port}`;
    // POSIX sh, as a login shell may be: the forward's process number goes to the script, which
    // ends it and removes what was downloaded.
    const command = [
      'T=$(mktemp -d)',
      `curl -fsSL https://github.com/tailscale/tailcat/releases/download/v${TAILCAT}/tailcat_${TAILCAT}_linux_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz | tar -xz -C "$T" tailcat`,
      `{ "$T/tailcat" forward ${route.slice(TAILCAT_ROUTE.length)} ${ticket.port}:${TUNNEL_HOST_PORT} >"$T/forward.log" 2>&1 & }`,
      `for i in $(seq 40); do curl -fs ${local}/healthz >/dev/null && break; sleep 1; done`,
      `curl -fsS "${local}${INSTALL_SCRIPT_PATH}?t=${ticket.secret}" | ORZEN_BOOT="$T" ORZEN_FORWARD_PID=$! bash`
    ].join(' && ');
    return { id: ticket.id, command, expiresAt: new Date(ticket.expires).toISOString() };
  }

  /// Whether a request carries a ticket still to be used: it may take the Host's bundle.
  allows(secret: string): boolean {
    const ticket = this.#tickets.get(secret);
    return Boolean(ticket && !ticket.joined && ticket.expires > Date.now());
  }

  /// The install script for a ticket's machine, or null for a ticket that is not good.
  script(secret: string): string | null {
    const ticket = this.allows(secret) ? this.#tickets.get(secret)! : null;
    if (!ticket) return null;
    const claude = this.#options.claudeHere() ? this.#options.name() : '';
    const relay = this.#options.relay().replace(/'/g, '');
    return installScript({ secret, port: ticket.port, name: ticket.name ?? '', claude, relay, node: process.versions.node });
  }

  /// The new machine's Host runs: the app that asked is told, once.
  join(secret: string, body: unknown): void {
    if (!this.allows(secret)) throw new HostError('forbidden', '安装命令已失效');
    const ticket = this.#tickets.get(secret)!;
    const given = (body ?? {}) as Record<string, unknown>;
    const routes = Array.isArray(given.routes) ? given.routes.filter((route): route is string => typeof route === 'string' && route.startsWith(TAILCAT_ROUTE)) : [];
    if (typeof given.hostId !== 'string' || typeof given.token !== 'string' || !routes.length) throw new HostError('invalid', '新服务器的回报不完整');
    ticket.joined = { hostId: given.hostId, name: String(given.name ?? ticket.name ?? given.hostId).slice(0, 60), routes, token: given.token };
  }

  /// Where a command stands: what the new machine reported, once it has.
  status(id: unknown): { joined: Joined | null; expired: boolean } {
    const ticket = [...this.#tickets.values()].find(ticket => ticket.id === id);
    if (!ticket) return { joined: null, expired: true };
    return { joined: ticket.joined, expired: !ticket.joined && ticket.expires <= Date.now() };
  }

  #sweep(): void {
    const old = Date.now() - TICKET_MS;
    for (const [secret, ticket] of this.#tickets) if (ticket.expires < old) this.#tickets.delete(secret);
  }
}

/// A value as the shell reads it back unchanged: this Host's name is whatever the machine is
/// called, and spliced in as it was, a name with a quote or $(…) in it ran as a command there.
function shellQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/// Runs on the new machine as the user that pasted the command: Node when it has none new enough,
/// the Host as that user's service (scripts/install-systemd.sh), then the report. ORZEN_SERVICE and
/// ORZEN_PORT install a second Host beside one already there, as a test does.
function installScript({ secret, port, name, claude, relay, node }: { secret: string; port: number; name: string; claude: string; relay: string; node: string }): string {
  return `#!/bin/bash
set -euo pipefail
MAC="http://127.0.0.1:${port}"
TICKET="${secret}"
CLAUDE_MACHINE=${shellQuoted(claude)}
SERVICE="\${ORZEN_SERVICE:-orzen-host}"
LISTEN="\${ORZEN_PORT:-${identity.port}}"
NAME="\${ORZEN_HOST_NAME:-${name}}"
NAME="\${NAME:-$(hostname -s)}"
CONFIG_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/$SERVICE"
DATA_DIR="\${XDG_DATA_HOME:-$HOME/.local/share}/$SERVICE"
BOOT="\${ORZEN_BOOT:-$(mktemp -d)}"
finish() {
  [ -n "\${ORZEN_FORWARD_PID:-}" ] && kill "$ORZEN_FORWARD_PID" 2>/dev/null || true
  rm -rf "$BOOT"
}
trap finish EXIT
trap 'echo "安装停在脚本第 $LINENO 行" >&2' ERR
[ "$(uname -s)" = Linux ] || { echo "只能装在 Linux 上" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "这台主机没有 systemd" >&2; exit 1; }
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "不支持 $(uname -m)" >&2; exit 1 ;; esac
new_enough() { command -v node >/dev/null && [ "$(node -p 'const [a, b] = process.versions.node.split(".").map(Number); a > 22 || (a === 22 && b >= 18)')" = true ]; }
if ! new_enough; then
  echo "下载 Node.js ${node}…"
  mkdir -p "$DATA_DIR/node"
  curl -fsSL --retry 3 -o "$BOOT/node.tgz" "https://nodejs.org/dist/v${node}/node-v${node}-linux-$ARCH.tar.gz"
  tar -xzf "$BOOT/node.tgz" -C "$DATA_DIR/node" --strip-components 1
  export PATH="$DATA_DIR/node/bin:$PATH"
fi
echo "下载 OrZen Host…"
mkdir -p "$BOOT/host"
# To a file first: through the tunnel a download can break off, and is tried again.
curl -fsS --retry 3 --retry-all-errors -H "Authorization: Bearer $TICKET" -D "$BOOT/headers" -o "$BOOT/host.tgz" "$MAC/v2/update-bundle?platform=linux&arch=$ARCH"
tar -xzf "$BOOT/host.tgz" -C "$BOOT/host"
# The commit the bundle is at comes in a header, as it does to a Host that updates; the staged
# version is named and reported by it.
BUILD="$( (grep -i '^x-orzen-build:' "$BOOT/headers" || true) | tail -n 1 | cut -d ' ' -f 2- | tr -d '\\r')"
[ -z "$BUILD" ] || printf '%s\\n' "$BUILD" > "$BOOT/host/build.json"
mkdir -p "$CONFIG_DIR"
if [ ! -f "$CONFIG_DIR/env" ]; then
  (umask 077 && {
    echo "# 只监听本机，从外面经隧道连接"
    echo "ORZEN_BIND_ADDRESS=127.0.0.1"
    echo "ORZEN_PORT=$LISTEN"
    echo "ORZEN_HOST_NAME=$NAME"
    if [ -n "$CLAUDE_MACHINE" ]; then echo "ORZEN_CLAUDE_MACHINE=$CLAUDE_MACHINE"; fi
  } > "$CONFIG_DIR/env")
fi
ORZEN_SERVICE="$SERVICE" bash "$BOOT/host/scripts/install-systemd.sh"
echo "等新的 Host 启动，再告诉这台 Mac…"
node --disable-warning=ExperimentalWarning "$BOOT/host/scripts/install-join.ts" --port="$LISTEN" --token-file="$CONFIG_DIR/token" --to="$MAC" --ticket="$TICKET" --relay='${relay}'
echo "已装好：$NAME。回到 Mac 的设置，它会自动添加这台主机。"
`;
}
