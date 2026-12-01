import { existsSync } from 'node:fs';
import type { Extension } from '../../contracts/extensions.ts';
import { LineProcess } from '../../contracts/line-process.ts';
import { TUNNEL_PROGRAM } from '../../contracts/tunnel.ts';

export interface TunnelOptions {
  /// The tunnel's program; by default the one built for this machine (`TUNNEL_PROGRAM`).
  program?: string;
  /// How long the program is left alone after it stops, doubling up to a minute.
  restartMs?: number;
  /// How often saved settings are compared with what the program runs with.
  checkMs?: number;
}

export type TunnelState = 'off' | 'unavailable' | 'starting' | 'serving' | 'failed';

/// A route through the tunnel, as devices keep it: the address is not case-insensitive, so it goes
/// in the path rather than as a host name.
const route = (address: string) => `tailcat://tunnel/${address}`;

/// Reaches this machine from anywhere: without an account, a VPN or an open port, through
/// `orzen-tunnel`, which runs beside the Host and passes connections to its own address. The Host
/// itself still only listens and checks tokens (docs/connection.md). Pairing tells devices the
/// address as one more route, after the local ones, and devices ask for it when connected, so one
/// paired at home can go on from outside.
export function tunnel({ program, restartMs = 5_000, checkMs = 5_000 }: TunnelOptions = {}): Extension {
  /// The program, from when it is started.
  let child: Promise<LineProcess> | null = null;
  let state: TunnelState = 'off';
  let address: string | null = null;
  let reason: string | null = null;
  let running = '';
  let wait = restartMs;
  let stopped = false;
  let restart: NodeJS.Timeout | null = null;
  let check: NodeJS.Timeout | null = null;
  const end = () => {
    if (restart) clearTimeout(restart);
    restart = null;
    const ending = child;
    child = null;
    void ending?.then(started => started.stop({ terminate: true, graceMs: 5_000 }), () => undefined);
  };
  return {
    name: 'tunnel',
    description: '不用账号、VPN 或开放端口，从外面连到这台主机',
    settings: [
      { key: 'enabled', label: '从外面连到这台主机', type: 'boolean', default: true },
      {
        key: 'relay', label: '自己的中继', description: '留空时用公共中继。可以写 host:port。改了之后地址会变，设备要重新配对', type: 'text', default: ''
      },
      { key: 'relayOnly', label: '只走中继', description: '不尝试直连，用于这台主机的 UDP 会丢包时', type: 'boolean', default: false }
    ],
    setup(host) {
      stopped = false;
      const binary = program ?? TUNNEL_PROGRAM;
      const wanted = () => {
        const { enabled, relay, relayOnly } = host.settings();
        return enabled ? JSON.stringify({ relay: String(relay ?? '').trim(), relayOnly: Boolean(relayOnly) }) : '';
      };
      const start = () => {
        end();
        running = wanted();
        address = null;
        reason = null;
        if (!running) {
          state = 'off';
          return;
        }
        if (!existsSync(binary)) {
          state = 'unavailable';
          reason = '这台主机没有隧道程序';
          return;
        }
        const { relay, relayOnly } = JSON.parse(running) as { relay: string; relayOnly: boolean };
        state = 'starting';
        /// It stopped, or never started: it is started again after a while.
        const ended = (code: number | null, why: string) => {
          if (child !== started) return;
          child = null;
          address = null;
          state = 'failed';
          reason ??= why;
          host.log('exited', { code, reason });
          if (stopped) return;
          restart = setTimeout(start, wait);
          restart.unref();
          wait = Math.min(wait * 2, 60_000);
        };
        const started = LineProcess.start(binary, [
          'serve', '--dir', host.paths.data, '--target', host.localAddress, '--exit-with-stdin',
          ...(relay ? ['--relay', relay] : []), ...(relayOnly ? ['--relay-only'] : [])
        ], {}, {
          label: '隧道', log: host.log,
          onMessage: message => {
            if (message.event === 'serving' && message.address) {
              address = message.address;
              state = 'serving';
              wait = restartMs;
              reason = null;
              host.log('serving', {});
            } else if (message.event === 'failed') {
              reason = message.error ?? '隧道没有启动';
            }
          },
          onExit: code => ended(code, `隧道退出了（${code ?? '信号'}）`)
        });
        child = started;
        started.catch((error: Error) => ended(null, error.message));
      };
      host.routes(() => (address ? [route(address)] : []));
      host.method('status', () => {
        // Settings just changed: answer about them, not about what is still running.
        if (wanted() !== running) start();
        const { relay, relayOnly } = host.settings();
        return { state, address, route: address ? route(address) : null, reason, relay: String(relay ?? ''), relayOnly: Boolean(relayOnly) };
      });
      // Started as a task, which runs once the Host has opened to apps: a version tried and given
      // up never reaches the network. Settings can change from any app; the program takes them at
      // its start.
      host.tasks.handle('start', async () => {
        const follow = () => {
          if (wanted() !== running) start();
        };
        follow();
        check ??= setInterval(follow, checkMs);
        check.unref();
        return { status: 'done' };
      });
      host.tasks.schedule({ kind: 'start' });
    },
    async stop() {
      stopped = true;
      if (check) clearInterval(check);
      check = null;
      end();
      running = '';
      state = 'off';
      address = null;
      wait = restartMs;
    }
  };
}

export default tunnel;
