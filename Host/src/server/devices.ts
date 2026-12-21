import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';
import type { Store } from '../store/store.ts';

const STATE: [string, string] = ['host', 'devices'];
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
}

export type Access = { kind: 'owner' } | { kind: 'device'; device: Device } | { kind: 'machine'; machine: string };

export class Devices {
  #store: Store;
  #ownerToken: string;

  constructor(store: Store, ownerToken: string) {
    this.#store = store;
    this.#ownerToken = ownerToken;
  }

  /// No owner token: every connection is taken as the owner's.
  get open(): boolean {
    return !this.#ownerToken;
  }

  authenticate(presented: string): Access | null {
    if (!this.#ownerToken) return { kind: 'owner' };
    if (equal(presented, this.#ownerToken)) return { kind: 'owner' };
    if (!presented) return null;
    const hash = digest(presented);
    const device = this.#all().find(entry => entry.tokenHash === hash);
    return device ? { kind: 'device', device: visible(device) } : null;
  }

  admit({ id, name, platform }: { id: string; name: string; platform: string | null }): { device: Device; token: string } {
    const known = this.#all().find(entry => entry.id === id);
    const token = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id, name: name.trim().slice(0, 80) || '设备', platform: platform?.trim().slice(0, 40) || null,
      createdAt: known?.createdAt ?? new Date().toISOString(), lastSeenAt: known?.lastSeenAt ?? null, tokenHash: digest(token)
    };
    this.#save(device);
    return { device: visible(device), token };
  }

  list(): Device[] {
    return this.#all().map(visible);
  }

  revoke(id: string): void {
    if (this.#all().some(entry => entry.id === id)) this.#remove(id);
  }

  seen(id: string): void {
    const device = this.#all().find(entry => entry.id === id);
    if (!device) return;
    this.#save({ ...device, lastSeenAt: new Date().toISOString() });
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

function visible({ tokenHash: _hash, ...device }: StoredDevice): Device {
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
