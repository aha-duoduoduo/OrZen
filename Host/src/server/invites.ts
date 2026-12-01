import { HostError } from '../contracts/errors.ts';
import type { MachineNetwork } from '../contracts/machines.ts';

/// How long an invitation holds.
const LIFETIME_MS = 10 * 60_000;
const MAX_WAITING = 50;
const MAX_BLOB = 16_384;
const ID = /^[A-Za-z0-9_-]{43}$/;

/// Invitations to the owner's devices (docs/connection.md). The device inviting leaves here what
/// the new device takes: the owner's key and machines, sealed with a key only the invitation's link
/// holds; this Host keeps it under the link's id and cannot open it. It is taken once, within ten
/// minutes, from whichever machine the new device reaches first, which tells the others; the device
/// that invited may be gone by then.
export class Invites {
  #waiting = new Map<string, { blob: string; expires: number }>();
  #machines: MachineNetwork;
  #now: () => number;

  constructor(machines: MachineNetwork, now: () => number = Date.now) {
    this.#machines = machines;
    this.#now = now;
    machines.handle('invites', {
      note: (_from, method, params) => {
        if (method === 'used' && typeof params?.id === 'string') this.#waiting.delete(params.id);
      }
    });
  }

  /// Keeps an invitation's sealed contents; when it no longer holds.
  deposit(id: unknown, blob: unknown): { expiresAt: string } {
    if (typeof id !== 'string' || !ID.test(id)) throw new HostError('invalid', '邀请的编号不对');
    if (typeof blob !== 'string' || !blob || blob.length > MAX_BLOB) throw new HostError('invalid', '邀请的内容不对');
    this.#sweep();
    if (this.#waiting.size >= MAX_WAITING) throw new HostError('busy', '邀请太多，请稍后再试');
    const expires = this.#now() + LIFETIME_MS;
    this.#waiting.set(id, { blob, expires });
    return { expiresAt: new Date(expires).toISOString() };
  }

  /// The sealed contents, once: the other machines are told it was taken.
  redeem(id: unknown): string {
    this.#sweep();
    const waiting = typeof id === 'string' ? this.#waiting.get(id) : undefined;
    if (!waiting) throw new HostError('not_found', '邀请不存在、已经用过或已过期');
    this.#waiting.delete(id as string);
    // A machine not connected now hears it when it is again, as notes wait for the connection.
    for (const machine of this.#machines.list()) this.#machines.note(machine.id, 'invites.used', { id });
    return waiting.blob;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, { expires }] of this.#waiting) if (expires < now) this.#waiting.delete(id);
  }
}
