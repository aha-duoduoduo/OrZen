import { createHash, timingSafeEqual } from 'node:crypto';
import { HostError } from '../contracts/errors.ts';
import type { MachineNetwork } from '../contracts/machines.ts';

const LIFETIME_MS = 10 * 60_000;
const MAX_INVITATIONS = 50;
const MAX_BLOB = 16_384;
const ID = /^[A-Za-z0-9_-]{43}$/;
const CLAIM = /^[A-Za-z0-9_-]{43}$/;

type Invitation =
  | { expires: number; blob: string; taken: false }
  | { expires: number; blob: string | null; taken: true; claim: Buffer | null };

/// Each invitation goes to one recipient. The Host that claimed it can resend the same sealed
/// contents to the same claimant until expiration. All other Hosts mark it used.
export class Invites {
  #invitations = new Map<string, Invitation>();
  #machines: MachineNetwork;
  #now: () => number;

  constructor(machines: MachineNetwork, now: () => number = Date.now) {
    this.#machines = machines;
    this.#now = now;
    machines.handle('invites', {
      note: (_from, method, params) => {
        if (method !== 'used' || typeof params?.id !== 'string' || !ID.test(params.id)) return;
        this.#sweep();
        const known = this.#invitations.get(params.id);
        this.#invitations.set(params.id, { expires: known?.expires ?? this.#now() + LIFETIME_MS, blob: null, taken: true, claim: null });
      }
    });
  }

  deposit(id: unknown, blob: unknown): { expiresAt: string } {
    if (typeof id !== 'string' || !ID.test(id)) throw new HostError('invalid', '邀请的编号不对');
    if (typeof blob !== 'string' || !blob || blob.length > MAX_BLOB) throw new HostError('invalid', '邀请的内容不对');
    this.#sweep();
    const entry = this.#invitations.get(id);
    if (entry?.taken) return { expiresAt: new Date(entry.expires).toISOString() };
    if (!entry && this.#invitations.size >= MAX_INVITATIONS) throw new HostError('busy', '邀请太多，请稍后再试');
    const expires = this.#now() + LIFETIME_MS;
    this.#invitations.set(id, { blob, expires, taken: false });
    return { expiresAt: new Date(expires).toISOString() };
  }

  redeem(id: unknown, claimant?: unknown): string {
    this.#sweep();
    if (typeof id !== 'string') throw this.#missing();
    const entry = this.#invitations.get(id);
    if (!entry) throw this.#missing();
    if (claimant !== undefined && (typeof claimant !== 'string' || !CLAIM.test(claimant))) {
      throw new HostError('invalid', '邀请领取凭据无效');
    }
    const claim = typeof claimant === 'string' ? createHash('sha256').update(claimant).digest() : null;
    if (entry.taken) {
      if (entry.blob && entry.claim && claim && timingSafeEqual(entry.claim, claim)) return entry.blob;
      throw this.#missing();
    }
    this.#invitations.set(id, { ...entry, taken: true, claim });
    for (const machine of this.#machines.list()) this.#machines.note(machine.id, 'invites.used', { id });
    return entry.blob;
  }

  #missing(): HostError { return new HostError('not_found', '邀请不存在、已经用过或已过期'); }

  #sweep(): void {
    const now = this.#now();
    for (const [id, { expires }] of this.#invitations) if (expires <= now) this.#invitations.delete(id);
  }
}
