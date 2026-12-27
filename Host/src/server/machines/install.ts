import { randomBytes, randomUUID } from 'node:crypto';
import { HostError } from '../../contracts/errors.ts';
import { identity } from '../../identity.ts';

export const INSTALL_SCRIPT_PATH = '/v2/install/script';
export const INSTALL_JOINED_PATH = '/v2/install/joined';
const TAILCAT = '0.8.0';
const MAC_FORWARD = 'OrZen.app/Contents/Resources/Host/host/tunnel/orzen-tunnel-darwin-arm64';
const TICKET_MS = 30 * 60_000;
/// How long a machine that joined waits for an app to add it to the owner's devices: the app may
/// be closed when the command runs, as when an agent runs it on a cloud machine.
const PENDING_MS = 24 * 60 * 60_000;
/// A name goes into the script in double quotes and into `${…:-name}`: none of the characters
/// that end or expand there, and no control characters.
const NAME = /^[^\p{Cc}"$`\\'{}]{1,40}$/u;
const TAILCAT_ROUTE = 'tailcat://tunnel/';
const TUNNEL_HOST_PORT = 8765;

export interface Joined {
  hostId: string;
  name: string;
  routes: string[];
  token: string;
}

interface Ticket {
  id: string;
  secret: string;
  name: string | null;
  port: number;
  expires: number;
  joined: Joined | null;
  joinedAt: number;
  /// The Host it installed, once among the owner's machines or taken out of them (a number taken
  /// out never joins again): its token is gone, and the panel that made the command hears which.
  settled: { hostId: string; how: Settled } | null;
}

type Settled = 'added' | 'removed';

export interface InstallOptions {
  routes: () => string[];
  relay: () => string;
  source: string | null;
  /// Whether a Host is among the owner's machines, or was taken out of them: a joined one waits for
  /// an app to add it until then, and is not offered again once it was.
  settled: (hostId: string) => Settled | null;
  /// The disk image (an https address) of a released Mac app, whose tunnel program a Mac's command
  /// forwards with: Tailcat publishes no Mac build (0.8.0, 2026-12-25). Null: the command is for Linux only.
  macImage: string | null;
}

export class Installs {
  #options: InstallOptions;
  #tickets = new Map<string, Ticket>();

  constructor(options: InstallOptions) {
    this.#options = options;
  }

  prepare(name: unknown): { id: string; command: string; expiresAt: string } {
    if (!this.#options.source) throw new HostError('unsupported', '这台主机没有 Host 的源码，不能给新服务器安装');
    const route = this.#options.routes().find(route => route.startsWith(TAILCAT_ROUTE));
    if (!route) throw new HostError('unsupported', '这台主机的隧道没有启动');
    this.#sweep();
    const ticket: Ticket = {
      id: randomUUID(), secret: randomBytes(24).toString('base64url'), name: nameOf(name),
      port: 40_000 + randomBytes(2).readUInt16BE() % 20_000, expires: Date.now() + TICKET_MS, joined: null, joinedAt: 0, settled: null
    };
    this.#tickets.set(ticket.secret, ticket);
    const address = route.slice(TAILCAT_ROUTE.length);
    // POSIX sh, as a login shell may be, and no exit, which would close a terminal it is pasted
    // in. The forward's process number goes to the script, which ends it; whatever fails, the
    // forward is ended, the downloads removed and the command fails. Tailcat's forward listens on
    // the port it is given; the tunnel program's says where it listens.
    const linux = [
      `curl -fsSL https://github.com/tailscale/tailcat/releases/download/v${TAILCAT}/tailcat_${TAILCAT}_linux_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz | tar -xz -C "$T" tailcat`,
      `{ "$T/tailcat" forward ${address} ${ticket.port}:${TUNNEL_HOST_PORT} >"$T/forward.log" 2>&1 & F=\${!}; P0=${ticket.port}; }`
    ].join(' && ');
    const image = this.#options.macImage;
    const forward = image ? [
      'if [ "$(uname -s)" = Darwin ]; then { [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || { echo "只支持 Apple 芯片的 Mac" >&2; false; }; }',
      `curl -fsSL -o "$T/OrZen.dmg" ${image}`,
      'hdiutil attach -quiet -nobrowse -readonly -mountpoint "$T/m" "$T/OrZen.dmg"',
      `{ cp "$T/m/${MAC_FORWARD}" "$T/forward"; C=$?; hdiutil detach -quiet "$T/m"; rm -f "$T/OrZen.dmg"; [ "$C" = 0 ]; }`,
      `{ "$T/forward" forward --address ${address} >"$T/forward.log" 2>&1 & F=\${!}; }; else ${linux}; fi`
    ].join(' && ') : linux;
    const command = [
      `T=$(mktemp -d); F=; P=; P0=; R=1; { ${forward}`,
      `for i in $(seq 60); do P=\${P0:-$(sed -n 's/.*"port":\\([0-9][0-9]*\\).*/\\1/p' "$T/forward.log" | head -n 1)}; [ -n "$P" ] && curl -fs "http://127.0.0.1:$P/healthz" >/dev/null && break; P=; sleep 1; done; [ -n "$P" ]`,
      `curl -fsS -o "$T/install.sh" "http://127.0.0.1:$P${INSTALL_SCRIPT_PATH}?t=${ticket.secret}"`,
      'ORZEN_BOOT="$T" ORZEN_FORWARD_PID="$F" ORZEN_INSTALL_PORT="$P" bash "$T/install.sh"; R=$?; [ -z "$F" ] || kill "$F" 2>/dev/null; rm -rf "$T"; [ "$R" = 0 ] || echo "没有装好，也没有连上" >&2; }; [ "$R" = 0 ]'
    ].join(' && ');
    return { id: ticket.id, command, expiresAt: new Date(ticket.expires).toISOString() };
  }

  /// The name typed after the command was made, for the machine to take when the command runs.
  rename(id: unknown, name: unknown): void {
    const ticket = this.#find(id);
    if (ticket && !ticket.joinedAt) ticket.name = nameOf(name);
  }

  /// The owner does not want it any more: the command no longer works, and what it reported is
  /// not offered for adding.
  cancel(id: unknown): void {
    const ticket = this.#find(id);
    if (ticket) this.#tickets.delete(ticket.secret);
  }

  allows(secret: string): boolean {
    const ticket = this.#tickets.get(secret);
    return Boolean(ticket && !ticket.joinedAt && ticket.expires > Date.now());
  }

  script(secret: string): string | null {
    const ticket = this.allows(secret) ? this.#tickets.get(secret)! : null;
    if (!ticket) return null;
    const relay = this.#options.relay().replace(/'/g, '');
    return installScript({ secret, port: ticket.port, name: ticket.name ?? '', relay, node: process.versions.node, mac: Boolean(this.#options.macImage) });
  }

  join(secret: string, body: unknown): void {
    if (!this.allows(secret)) throw new HostError('forbidden', '安装命令已失效');
    const ticket = this.#tickets.get(secret)!;
    const given = (body ?? {}) as Record<string, unknown>;
    const routes = Array.isArray(given.routes) ? given.routes.filter((route): route is string => typeof route === 'string' && route.startsWith(TAILCAT_ROUTE)) : [];
    if (typeof given.hostId !== 'string' || typeof given.token !== 'string' || !routes.length) throw new HostError('invalid', '新服务器的回报不完整');
    if (this.#options.settled(given.hostId) === 'removed') {
      ticket.joinedAt = Date.now();
      ticket.settled = { hostId: given.hostId, how: 'removed' };
      throw new HostError('forbidden', '这台服务器以前被移除过，不能再加入');
    }
    ticket.joined = { hostId: given.hostId, name: String(given.name ?? ticket.name ?? given.hostId).slice(0, 60), routes, token: given.token };
    ticket.joinedAt = Date.now();
  }

  /// The machines that joined and no app has added yet, for one connected with the owner's key to
  /// add them without the settings panel open.
  pending(): Array<{ id: string } & Joined> {
    this.#sweep();
    return [...this.#tickets.values()].filter(ticket => ticket.joined).map(ticket => ({ id: ticket.id, ...ticket.joined! }));
  }

  status(id: unknown): { joined: Joined | null; expired: boolean; added?: string; removed?: true } {
    this.#sweep();
    const ticket = this.#find(id);
    if (!ticket) return { joined: null, expired: true };
    if (ticket.settled?.how === 'added') return { joined: null, expired: false, added: ticket.settled.hostId };
    if (ticket.settled) return { joined: null, expired: false, removed: true };
    return { joined: ticket.joined, expired: !ticket.joined && ticket.expires <= Date.now() };
  }

  #find(id: unknown): Ticket | undefined {
    return [...this.#tickets.values()].find(ticket => ticket.id === id);
  }

  /// A joined machine's owner token goes once it was added (or taken out) or after a day; the
  /// ticket half an hour after the command stopped working.
  #sweep(): void {
    const old = Date.now() - TICKET_MS, stale = Date.now() - PENDING_MS;
    for (const [secret, ticket] of this.#tickets) {
      const how = ticket.joined && this.#options.settled(ticket.joined.hostId);
      if (how) {
        ticket.settled = { hostId: ticket.joined!.hostId, how };
        ticket.joined = null;
      }
      if (ticket.joined ? ticket.joinedAt <= stale : ticket.expires < old) this.#tickets.delete(secret);
    }
  }
}

function nameOf(name: unknown): string | null {
  return typeof name === 'string' && NAME.test(name.trim()) ? name.trim() : null;
}

/// Runs on the new machine as the user that pasted the command: Node when it has none new enough,
/// the Host as that user's systemd service (scripts/install-systemd.sh), or where no systemd runs
/// it, as in a container whose first process is tini (or on a Mac, with `mac`), started by itself
/// (scripts/install-detached.sh), then the report. ORZEN_SERVICE and ORZEN_PORT install a second
/// Host beside one already there, as a test does. A Mac's bash is 3.2.
function installScript({ secret, port, name, relay, node, mac }: { secret: string; port: number; name: string; relay: string; node: string; mac: boolean }): string {
  const platform = mac ? `case "$(uname -s)" in Linux) PLATFORM=linux ;; Darwin) PLATFORM=darwin ;; *) echo "只能装在 Linux 或 macOS 上" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "不支持 $(uname -m)" >&2; exit 1 ;; esac
# A terminal under Rosetta says x86_64 on Apple silicon.
[ "$PLATFORM" != darwin ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" != 1 ] || ARCH=arm64` : `[ "$(uname -s)" = Linux ] || { echo "只能装在 Linux 上" >&2; exit 1; }
PLATFORM=linux
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "不支持 $(uname -m)" >&2; exit 1 ;; esac`;
  return `#!/bin/bash
set -euo pipefail
MAC="http://127.0.0.1:\${ORZEN_INSTALL_PORT:-${port}}"
TICKET="${secret}"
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
${platform}
# A user's systemd answers; where none runs (tini as the first process), the systemctl program
# may still be there.
if [ "$PLATFORM" = linux ] && command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then RUNS=systemd; else RUNS=detached; fi
# The Node that runs it runs the tunnel program too, which the bundle has for $ARCH only.
new_enough() { command -v node >/dev/null && [ "$(node -p 'const [a, b] = process.versions.node.split(".").map(Number); (a > 22 || (a === 22 && b >= 18)) && process.arch === process.argv[1]' "$ARCH")" = true ]; }
if ! new_enough; then
  echo "下载 Node.js ${node}…"
  mkdir -p "$DATA_DIR/node"
  curl -fsSL --retry 3 -o "$BOOT/node.tgz" "https://nodejs.org/dist/v${node}/node-v${node}-$PLATFORM-$ARCH.tar.gz"
  tar -xzf "$BOOT/node.tgz" -C "$DATA_DIR/node" --strip-components 1
  export PATH="$DATA_DIR/node/bin:$PATH"
fi
echo "下载 OrZen Host…"
mkdir -p "$BOOT/host"
# To a file first: through the tunnel a download can break off, and is tried again.
curl -fsS --retry 3 --retry-all-errors -H "Authorization: Bearer $TICKET" -D "$BOOT/headers" -o "$BOOT/host.tgz" "$MAC/v2/update-bundle?platform=$PLATFORM&arch=$ARCH"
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
  } > "$CONFIG_DIR/env")
fi
ORZEN_SERVICE="$SERVICE" bash "$BOOT/host/scripts/install-$RUNS.sh"
echo "等新的 Host 启动，再告诉这台 Mac…"
node --disable-warning=ExperimentalWarning "$BOOT/host/scripts/install-join.ts" --port="$LISTEN" --token-file="$CONFIG_DIR/token" --to="$MAC" --ticket="$TICKET" --relay='${relay}'
if [ "$RUNS" = systemd ]; then
  echo "已装好：\${NAME}。回到 Mac 的设置，它会自动添加这台主机。"
else
  echo "已连上：\${NAME}。你的 App 连着发出命令的那台 Mac 时，会自动把它加入你的设备。"
  echo "这台机器的进程停掉后（例如休眠唤醒后），运行 bash $CONFIG_DIR/start.sh 重新启动并连上。"
fi
`;
}
