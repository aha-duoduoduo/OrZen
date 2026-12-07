import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';
import type { Store } from '../store/store.ts';

const STATE: [string, string] = ['host', 'devices'];
/// Addresses that only this machine reaches.
export const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface Device {
  id: string;
  name: string;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

interface StoredDevice extends Device {
  tokenHash: string;
  /// The record this device was paired under before it had a certificate, dropped once it comes in
  /// with the token its certificate got it.
  replaces?: string;
}

/// Who a request is: the owner, holding the token the Host was installed with, one of the owner's
/// devices with the token its certificate got it (`device-sessions.ts`), or another of the owner's
/// machines with a ticket it asked for (`server/machines/`), which only fetches what machines fetch
/// from each other. A device does what the owner does: only the owner's devices get certificates.
export type Access = { kind: 'owner' } | { kind: 'device'; device: Device } | { kind: 'machine'; machine: string };

/// The owner's devices that connected here, each by the certificate the owner's key signed for it
/// (docs/connection.md), with the token it was last given for it. A device the owner took out goes
/// from here; its certificate is refused by the revocation the machines keep and pass on. Tokens
/// are kept as hashes.
export class Devices {
  #store: Store;
  #ownerToken: string;
  #replaced: (id: string) => void;

  /// `replaced`: a record a device was paired under went, as it came in under its certificate.
  constructor(store: Store, ownerToken: string, replaced: (id: string) => void = () => undefined) {
    this.#store = store;
    this.#ownerToken = ownerToken;
    this.#replaced = replaced;
    // Kept by Hosts before: a device taken out stayed, marked.
    for (const device of this.#all()) if ((device as { revokedAt?: string | null }).revokedAt) this.#remove(device.id);
  }

  /// Without an owner token the Host only listens on this machine, and everyone is the owner.
  authenticate(presented: string): Access | null {
    if (!this.#ownerToken) return { kind: 'owner' };
    if (equal(presented, this.#ownerToken)) return { kind: 'owner' };
    if (!presented) return null;
    const hash = digest(presented);
    const device = this.#all().find(entry => entry.tokenHash === hash);
    return device ? { kind: 'device', device: visible(device) } : null;
  }

  /// A fresh token for a device whose certificate held: its record made or brought up to date.
  /// `previous`, the token it had from pairing with this machine before certificates: that record
  /// goes once the device comes in with the new token, and answers till then, so a device that
  /// lost the new one before keeping it trades again.
  admit({ id, name, platform }: { id: string; name: string; platform: string | null }, previous?: string): { device: Device; token: string } {
    const known = this.#all().find(entry => entry.id === id);
    const paired = previous ? this.authenticate(previous) : null;
    const replaces = paired?.kind === 'device' && paired.device.id !== id ? paired.device.id : known?.replaces;
    const token = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id, name: name.trim().slice(0, 80) || '设备', platform: platform?.trim().slice(0, 40) || null,
      createdAt: known?.createdAt ?? new Date().toISOString(), lastSeenAt: known?.lastSeenAt ?? null, tokenHash: digest(token),
      ...(replaces ? { replaces } : {})
    };
    this.#save(device);
    return { device: visible(device), token };
  }

  list(): Device[] {
    return this.#all().map(visible);
  }

  /// The owner took the device out: its record and token go.
  revoke(id: string): void {
    if (this.#all().some(entry => entry.id === id)) this.#remove(id);
  }

  /// A device came in with its token: the record it was paired under before goes now.
  seen(id: string): void {
    const device = this.#all().find(entry => entry.id === id);
    if (!device) return;
    const { replaces, ...rest } = device;
    this.#save({ ...rest, lastSeenAt: new Date().toISOString() });
    if (replaces && this.#all().some(entry => entry.id === replaces)) {
      this.#remove(replaces);
      this.#replaced(replaces);
    }
  }

  #all(): StoredDevice[] {
    return this.#store.states<StoredDevice>(...STATE).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  #save(device: StoredDevice): void {
    this.#store.write(tx => tx.setState(...STATE, device.id, device));
  }

  #remove(id: string): void {
    this.#store.write(tx => tx.setState(...STATE, id, null));
  }
}

/// Addresses a device can reach this Host at, in the order to try them: the configured ones, or
/// else this machine's network addresses and name. The Host does not tell which network an
/// address belongs to. Listening on this machine only, it has none to offer.
export function routes(configured: string[], port: number, bindAddress: string, interfaces = networkInterfaces()): string[] {
  if (configured.length) return configured;
  if (LOOPBACK.has(bindAddress)) return [];
  const addresses = Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal && !ELSEWHERE.some(range => range.test(entry.address)))
    .map(entry => `ws://${entry.address}:${port}`);
  return [`ws://${hostname()}:${port}`, ...addresses];
}

/// Interfaces that are not the network the machine is on: VPNs and proxies (Clash's, Tailscale's,
/// WireGuard's), the system's own links, virtual machines and containers. A device on the same
/// network never reaches their addresses; each told, it waits it out (2026-12-07, a friend's
/// phone was told a Clash interface's).
const VIRTUAL = /^(utun|tun|tap|wg|tailscale|zt|ppp|ipsec|gif|stf|awdl|llw|anpi|ap\d|bridge|vmnet|vboxnet|docker|br-|veth|virbr)/;
/// Addresses no other device on the network reaches: assigned by the system for want of one
/// (169.254/16), Tailscale's (100.64/10) and the range proxies take for their own (198.18/15).
const ELSEWHERE = [/^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^198\.1[89]\./];

function visible({ tokenHash: _hash, replaces: _replaces, ...device }: StoredDevice): Device {
  return device;
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
