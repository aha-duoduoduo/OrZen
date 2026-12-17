export const MACHINES_PATH = '/v2/machines';

export interface Signed {
  payload: string;
  signature: string;
}

export interface CertificateBody {
  hostId: string;
  name: string;
  key: string;
  issuedAt: string;
}

export interface DeviceCertificateBody {
  kind: 'device';
  deviceId: string;
  name: string;
  platform: string;
  key: string;
  issuedAt: string;
}

export interface HandoverBody {
  from: string;
  to: string;
  at: string;
}

export interface Handover extends Signed {
  countersignature: string;
}

export interface RevocationBody {
  revoked: string;
  at: string;
}

export interface MachineInfo {
  id: string;
  name: string;
  online: boolean;
  source: boolean;
}

export interface MachineHandlers {
  call?(from: MachineInfo, method: string, params: any): unknown;
  note?(from: MachineInfo, method: string, params: any): void;
  whileLeaving?: string[];
}

export type MachineEvent = 'online' | 'offline' | 'restarted';

export interface MachineNetwork {
  readonly id: string;
  readonly name: string;
  list(): MachineInfo[];
  find(idOrName: string): MachineInfo | null;
  ready(id: string, waitMs: number): Promise<boolean>;
  /// Calls `<namespace>.<method>` on that machine. It waits through a dropped connection, and
  /// fails when either Host restarted, as what the old process promised is gone.
  /// One whose `signal` aborts before it reached that machine does not reach it later.
  call<T = any>(id: string, method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  note(id: string, method: string, params?: unknown): void;
  handle(namespace: string, handlers: MachineHandlers): () => void;
  on(event: MachineEvent, listener: (machine: MachineInfo) => void): () => void;
  fetch(id: string, path: string): Promise<Response>;
}
