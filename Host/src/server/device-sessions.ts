import { randomBytes } from 'node:crypto';
import { HostError } from '../contracts/errors.ts';
import type { Device, Devices } from './devices.ts';
import type { MachineIdentity } from './machines/identity.ts';

/// How long a device has to sign what it was given.
const NONCE_MS = 2 * 60_000;
const MAX_NONCES = 200;

/// The owner's devices come in by their certificates (docs/connection.md): a device asks for a
/// random value, signs it and this Host's id with its own key, and hands that in with its
/// certificate; when the owner's key signed the certificate and has not taken the device out, the
/// device gets a token, as a paired one did.
export class DeviceSessions {
  #identity: MachineIdentity;
  #devices: Devices;
  #nonces = new Map<string, number>();

  constructor(identity: MachineIdentity, devices: Devices) {
    this.#identity = identity;
    this.#devices = devices;
  }

  challenge(): { nonce: string; hostId: string } {
    this.#enrolled();
    const now = Date.now();
    for (const [nonce, expires] of this.#nonces) if (expires < now) this.#nonces.delete(nonce);
    if (this.#nonces.size >= MAX_NONCES) throw new HostError('busy', '请求太多，请稍后再试');
    const nonce = randomBytes(24).toString('base64url');
    this.#nonces.set(nonce, now + NONCE_MS);
    return { nonce, hostId: this.#identity.hostId };
  }

  /// `previous`: the token the device had from pairing here before certificates (`Devices.admit`).
  open(certificate: unknown, nonce: string, proof: unknown, previous?: string): { device: Device; token: string } {
    this.#enrolled();
    const expires = this.#nonces.get(nonce);
    this.#nonces.delete(nonce);
    if (!expires || expires < Date.now()) throw new HostError('expired', '已过期，请重试');
    const body = this.#identity.deviceCertified(certificate);
    if (!body || !this.#identity.proven(body.key, nonce, proof)) throw new HostError('forbidden', '证书或签名不对，或这台设备已被移除');
    return this.#devices.admit({ id: body.deviceId, name: body.name, platform: body.platform ?? null }, previous);
  }

  #enrolled(): void {
    if (!this.#identity.owner) throw new HostError('unsupported', '这台主机还没有加入你的设备');
  }
}
