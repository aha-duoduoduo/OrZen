import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import type { CertificateBody, DeviceCertificateBody, Handover, HandoverBody, RevocationBody, Signed } from '../../contracts/machines.ts';
import { HostError } from '../../contracts/errors.ts';
import type { Store } from '../../store/store.ts';

const SCOPE = 'machines';
const PROOF = 'orzen-machines/1';

/// A machine this Host knows: its name and the routes it was last said to answer on, as of
/// `updatedAt`, which keeps the newest of what Hosts tell each other.
export interface KnownMachine {
  hostId: string;
  name: string;
  routes: string[];
  updatedAt: string;
  /// Names it went by before the owner renamed it: a machine named in a setting written before
  /// (as a server's `ORZEN_CLAUDE_MACHINE`) is still found by them.
  formerly?: string[];
}

/// This Host's place among the owner's machines: its own key, the owner's, the certificate the
/// owner signed for it, the Hosts the owner took out, and the machines it knows, with their routes.
/// Keys handed over to the owner's (`handover`) are trusted as the owner's: what they signed holds.
export class MachineIdentity {
  readonly hostId: string;
  #store: Store;
  /// Made the first time the owner asks for it.
  #private: KeyObject | null = null;
  #trusted: KeyObject[] | null = null;

  constructor(store: Store, hostId: string) {
    this.#store = store;
    this.hostId = hostId;
  }

  /// This Host's public key, raw, base64url.
  get key(): string {
    return createPublicKey(this.#privateKey()).export({ format: 'jwk' }).x!;
  }

  /// The owner's key, raw, base64url; null before the owner enrolled this Host.
  get owner(): string | null {
    return this.#get<string>('owner');
  }

  get certificate(): Signed | null {
    return this.#get<Signed>('certificate');
  }

  get name(): string | null {
    const certificate = this.certificate;
    return certificate ? (JSON.parse(certificate.payload) as CertificateBody).name : null;
  }

  /// Takes the owner's certificate for this Host. Another owner's starts over: the machines and
  /// revocations of the old one are not this one's.
  enroll(owner: string, certificate: Signed): CertificateBody {
    const ownerKey = publicKey(owner);
    const body = signedBody<CertificateBody>(ownerKey, certificate);
    if (!body || body.hostId !== this.hostId || typeof body.key !== 'string' || rawKey(body.key) !== this.key) throw new HostError('invalid', '证书不是给这台主机的');
    if (rawKey(owner) !== this.owner) {
      for (const key of ['revoked', 'directory', 'former', 'handovers']) this.#set(key, null);
    }
    this.#set('owner', rawKey(owner));
    this.#set('certificate', certificate);
    this.#trusted = null;
    return body;
  }

  /// What another Host's certificate says, when the owner signed it and has not taken that Host out.
  certified(certificate: unknown): CertificateBody | null {
    const body = this.#verified<CertificateBody>(certificate);
    if (!body || typeof body.hostId !== 'string' || typeof body.key !== 'string' || typeof body.name !== 'string') return null;
    return body.hostId === this.hostId || this.revoked(body.hostId) ? null : body;
  }

  /// What a device's certificate says, when the owner signed it and has not taken the device out.
  deviceCertified(certificate: unknown): DeviceCertificateBody | null {
    const body = this.#verified<DeviceCertificateBody>(certificate);
    if (!body || body.kind !== 'device' || typeof body.deviceId !== 'string' || typeof body.key !== 'string' || typeof body.name !== 'string') return null;
    return this.revoked(body.deviceId) ? null : body;
  }

  /// Keeps a revocation the owner signed; the Host it names, when it is new. This Host taken out is
  /// no longer enrolled, and knows no machines.
  revoke(revocation: unknown): string | null {
    const body = this.#verified<RevocationBody>(revocation);
    if (!body || typeof body.revoked !== 'string' || this.revoked(body.revoked)) return null;
    if (body.revoked === this.hostId) {
      for (const key of ['owner', 'certificate', 'revoked', 'directory', 'former', 'handovers']) this.#set(key, null);
      this.#trusted = null;
      return body.revoked;
    }
    this.#set('revoked', [...this.revocations(), revocation]);
    this.#set('directory', this.machines().filter(machine => machine.hostId !== body.revoked));
    return body.revoked;
  }

  /// Takes a handover both keys signed (`HandoverBody`): this Host's owner handing over moves it
  /// to the other key; one handed over to its owner is trusted from now on. Whether it was new here.
  handover(handover: unknown): boolean {
    const h = handover as Handover;
    if (!isSigned(h) || typeof h.countersignature !== 'string') return false;
    let body: HandoverBody;
    try {
      body = JSON.parse(h.payload) as HandoverBody;
      if (typeof body.from !== 'string' || typeof body.to !== 'string' || rawKey(body.from) === rawKey(body.to)) return false;
      if (!signedBody(publicKey(body.from), h) || !signedBody(publicKey(body.to), { payload: h.payload, signature: h.countersignature })) return false;
    } catch {
      return false;
    }
    const from = rawKey(body.from);
    const to = rawKey(body.to);
    const owner = this.owner;
    const former = this.former();
    if (owner === from) {
      this.#set('owner', to);
    } else if (owner !== to || former.includes(from)) {
      return false;
    }
    this.#set('former', [...former.filter(key => key !== to), from]);
    this.#set('handovers', [...this.handovers(), h]);
    this.#trusted = null;
    return true;
  }

  /// The keys handed over to the owner's.
  former(): string[] {
    return this.#get<string[]>('former') ?? [];
  }

  handovers(): Handover[] {
    return this.#get<Handover[]>('handovers') ?? [];
  }

  revocations(): Signed[] {
    return this.#get<Signed[]>('revoked') ?? [];
  }

  /// Whether a revocation it can verify takes out one it has taken out already.
  has(revocation: unknown): boolean {
    const body = this.#verified<RevocationBody>(revocation);
    return !!body && typeof body.revoked === 'string' && this.revoked(body.revoked);
  }

  revoked(hostId: string): boolean {
    return this.revocations().some(entry => (JSON.parse(entry.payload) as RevocationBody).revoked === hostId);
  }

  machines(): KnownMachine[] {
    return this.#get<KnownMachine[]>('directory') ?? [];
  }

  /// Takes what is newer than what this Host knows; returns the machines that changed.
  learn(entries: unknown): KnownMachine[] {
    if (!Array.isArray(entries)) return [];
    const known = new Map(this.machines().map(machine => [machine.hostId, machine]));
    const changed: KnownMachine[] = [];
    for (const entry of entries as Partial<KnownMachine>[]) {
      if (typeof entry?.hostId !== 'string' || typeof entry.name !== 'string' || !Array.isArray(entry.routes) || typeof entry.updatedAt !== 'string') continue;
      if (entry.hostId === this.hostId || this.revoked(entry.hostId)) continue;
      const current = known.get(entry.hostId);
      if (current && current.updatedAt >= entry.updatedAt) continue;
      const formerly = [...new Set([...(current?.formerly ?? []), ...(Array.isArray(entry.formerly) ? entry.formerly : []), ...(current ? [current.name] : [])])]
        .filter(name => typeof name === 'string' && name !== entry.name).slice(-8);
      const machine: KnownMachine = {
        hostId: entry.hostId, name: entry.name, routes: entry.routes.filter(route => typeof route === 'string'), updatedAt: entry.updatedAt,
        ...(formerly.length ? { formerly } : {})
      };
      known.set(machine.hostId, machine);
      changed.push(machine);
    }
    if (changed.length) this.#set('directory', [...known.values()]);
    return changed;
  }

  /// That this Host holds its key, for `to`, which sent `nonce`.
  prove(nonce: string, to: string): string {
    return sign(null, Buffer.from(`${PROOF}:${nonce}:${to}`), this.#privateKey()).toString('base64url');
  }

  /// Whether `proof` was made with `key` for this Host and `nonce`.
  proven(key: string, nonce: string, proof: unknown): boolean {
    if (typeof proof !== 'string') return false;
    try {
      return verify(null, Buffer.from(`${PROOF}:${nonce}:${this.hostId}`), publicKey(key), Buffer.from(proof, 'base64'));
    } catch {
      return false;
    }
  }

  #privateKey(): KeyObject {
    if (this.#private) return this.#private;
    let pem = this.#get<string>('key');
    if (!pem) {
      pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      this.#set('key', pem);
    }
    this.#private = createPrivateKey(pem);
    return this.#private;
  }

  /// What the owner's key, or one handed over to it, signed.
  #verified<T>(signed: unknown): T | null {
    const owner = this.owner;
    if (!owner || !isSigned(signed)) return null;
    this.#trusted ??= [owner, ...this.former()].map(publicKey);
    for (const key of this.#trusted) {
      const body = signedBody<T>(key, signed);
      if (body) return body;
    }
    return null;
  }

  #get<T>(key: string): T | null {
    return this.#store.state<T>(SCOPE, '', key);
  }

  #set(key: string, value: unknown): void {
    this.#store.write(tx => tx.setState(SCOPE, '', key, value));
  }
}

function rawKey(key: string): string {
  return Buffer.from(key, 'base64').toString('base64url');
}

function publicKey(key: string): KeyObject {
  const raw = Buffer.from(key, 'base64');
  if (raw.length !== 32) throw new HostError('invalid', '密钥的格式不对');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

function isSigned(value: unknown): value is Signed {
  return typeof (value as Signed)?.payload === 'string' && typeof (value as Signed)?.signature === 'string';
}

function signedBody<T>(owner: KeyObject, signed: Signed): T | null {
  try {
    if (!verify(null, Buffer.from(signed.payload), owner, Buffer.from(signed.signature, 'base64'))) return null;
    return JSON.parse(signed.payload) as T;
  } catch {
    return null;
  }
}
