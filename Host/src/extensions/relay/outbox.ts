import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import type { Reply } from './messaging.ts';

const OUTBOX = 'outbox';

/// Whether an answer that failed is to be sent again: that machine restarted while it went, or,
/// one older than 2026-12-12, refused it as it closed.
const toKeep = (error: unknown) => ['gone', 'busy'].includes(String((error as { code?: unknown }).code));

export function reply(host: HostApi, machine: string, answer: Reply): void {
  const keep = () => host.state.set(OUTBOX, [...(host.state.get<{ machine: string; reply: Reply }[]>(OUTBOX) ?? []), { machine, reply: answer }]);
  if (!host.machines.find(machine)?.online) return keep();
  host.machines.call(machine, 'reply', answer).catch((error: Error & { code?: string }) => {
    host.log('reply.failed', { machine, error: errorText(error) });
    if (!toKeep(error)) return;
    keep();
    if (error.code !== 'gone') return;
    // Back already: it came online before this failed.
    if (host.machines.find(machine)?.online) flush(host, machine);
  });
}

/// Machines whose kept answers are being sent, so two flushes do not send them side by side; and
/// those asked to flush again meanwhile, as when the machine came back while a call to it hung.
const flushing = new Set<string>();
const again = new Set<string>();

/// Sends the answers kept for a machine that is back, one at a time, each taken from the outbox
/// once that machine has it: one cut off on the way, by the machine going again or this Host
/// stopping, is still there to send next time. The other machine takes an answer it already has
/// as it did the first time (by its key), so one sent twice does no harm.
export function flush(host: HostApi, machine: string): void {
  const own = `${host.info.id}:${machine}`;
  if (flushing.has(own)) return void again.add(own);
  flushing.add(own);
  const same = (entry: { machine: string; reply: Reply }, sent: { machine: string; reply: Reply }) =>
    entry.machine === sent.machine && entry.reply.key === sent.reply.key && entry.reply.to === sent.reply.to;
  void (async () => {
    for (;;) {
      const next = (host.state.get<{ machine: string; reply: Reply }[]>(OUTBOX) ?? []).find(entry => entry.machine === machine);
      if (!next) return;
      try {
        await host.machines.call(machine, 'reply', next.reply);
      } catch (error) {
        host.log('reply.failed', { machine, error: errorText(error) });
        if (toKeep(error)) return;
      }
      const kept = host.state.get<{ machine: string; reply: Reply }[]>(OUTBOX) ?? [];
      const at = kept.findIndex(entry => same(entry, next));
      if (at >= 0) host.state.set(OUTBOX, [...kept.slice(0, at), ...kept.slice(at + 1)]);
    }
  })().finally(() => {
    flushing.delete(own);
    if (again.delete(own)) flush(host, machine);
  });
}
