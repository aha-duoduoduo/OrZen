// The owner's machines, each Host connected to every other (docs/cross-machine-conversations.md).
// The owner's key, which the apps keep in the keychain synced across the owner's devices, signs a
// certificate for each Host's own key and each device's (docs/connection.md); Hosts accept each other
// and the devices by those certificates, so each is enrolled once, whatever the number of others.

/// Where Hosts take each other's connections.
export const MACHINES_PATH = '/v2/machines';

/// Something the owner's key signed: `payload` is JSON, kept as it was signed.
export interface Signed {
  payload: string;
  signature: string;
}

/// What a certificate says: this key is this Host's. `key` is the raw Ed25519 key, base64url.
export interface CertificateBody {
  hostId: string;
  name: string;
  key: string;
  issuedAt: string;
}

/// What a device's certificate says: this key is this phone's, tablet's or Mac's. It connects to
/// any of the owner's Hosts with it (`/v2/session`).
export interface DeviceCertificateBody {
  kind: 'device';
  deviceId: string;
  name: string;
  platform: string;
  key: string;
  issuedAt: string;
}

/// Two owners made one (docs/connection.md): `from` hands its machines and devices over to `to`.
/// `from`'s key signs it and `to`'s countersigns, so neither can claim the other's alone.
export interface HandoverBody {
  from: string;
  to: string;
  at: string;
}

export interface Handover extends Signed {
  countersignature: string;
}

/// What a revocation says: this Host, or this device, is no longer one of the owner's.
export interface RevocationBody {
  revoked: string;
  at: string;
}

export interface MachineInfo {
  /// Its Host's id.
  id: string;
  name: string;
  online: boolean;
  /// Its Host has the source the others update from.
  source: boolean;
}

/// What another machine asks of this one, under a name space: `<namespace>.<method>`.
export interface MachineHandlers {
  call?(from: MachineInfo, method: string, params: any): unknown;
  note?(from: MachineInfo, method: string, params: any): void;
  /// The calls still answered while this Host closes (`Machines.leaving`).
  whileLeaving?: string[];
}

export type MachineEvent = 'online' | 'offline' | 'restarted';

/// This Host's connections to the owner's other machines.
export interface MachineNetwork {
  /// This Host's id.
  readonly id: string;
  /// This Host's name, as it is now: the owner can rename it.
  readonly name: string;
  /// The other machines this one knows.
  list(): MachineInfo[];
  /// A machine by its Host's id, or by its name (or one it had before it was renamed), ignoring case.
  find(idOrName: string): MachineInfo | null;
  /// Whether it is connected, within `waitMs`.
  ready(id: string, waitMs: number): Promise<boolean>;
  /// Calls `<namespace>.<method>` on that machine. It waits through a dropped connection, and
  /// fails when either Host restarted, as what the old process promised is gone.
  /// One whose `signal` aborts before it reached that machine does not reach it later.
  call<T = any>(id: string, method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  note(id: string, method: string, params?: unknown): void;
  /// Takes `<namespace>.*` from other machines; returns what takes it back.
  handle(namespace: string, handlers: MachineHandlers): () => void;
  /// `online` and `offline` as its connection comes and goes; `restarted` when its Host restarted,
  /// so what it held for this one is gone.
  on(event: MachineEvent, listener: (machine: MachineInfo) => void): () => void;
  /// An HTTP GET of `path` on that machine's Host.
  fetch(id: string, path: string): Promise<Response>;
}
