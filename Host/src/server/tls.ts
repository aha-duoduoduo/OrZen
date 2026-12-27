import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, verify, X509Certificate, type KeyObject } from 'node:crypto';
import type { CertificateBody, Handover, HandoverBody, Signed } from '../contracts/machines.ts';

/// How a Host's own TLS certificate says whose it is (docs/connection.md, "局域网加密"). The
/// certificate is self-signed and nobody's list of authorities knows it: beside its key it carries
/// what vouches for that key, as libp2p's does. The Host's machine key signs the TLS key, and the
/// owner's key signed the machine key when the Host joined. The apps read the same in
/// `OrZenKit/Sources/OrZenKit/HostTrust.swift`; both hold to `Host/protocol/fixtures/host-tls.json`.

export interface TlsProof {
  certificate: Signed;
  /// Owners whose keys became one, so that a certificate the one before signed still counts.
  handovers: Handover[];
  /// The machine key's, over the TLS key.
  signature: string;
}

/// 2.25 and a UUID of our own: the arc anyone may take an identifier from without registering.
const PROOF_OID = '2.25.258874103912735894627401859303782164529';
const COMMON_NAME = Buffer.from([0x55, 0x04, 0x03]);

export const makeTlsKey = (): string => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/// The point itself, uncompressed: what Apple's Security framework gives of a certificate's key.
export function tlsPoint(key: KeyObject): string {
  const { x, y } = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url');
}

export const tlsStatement = (hostId: string, point: string) => Buffer.from(`orzen-tls/1\n${hostId}\n${point}`);

/// What shows a client that this Host knows its token before it hands it over: a Host not among the
/// owner's devices yet has nothing else to be known by. Bound to the TLS key, so it is worth nothing
/// to one passing it on from a connection of its own.
export const tokenProof = (tokenHash: string, hostId: string, nonce: string, point: string) =>
  createHmac('sha256', tokenHash).update(`orzen-token/1\n${hostId}\n${nonce}\n${point}`).digest('base64url');

/// Names a token without giving it.
export const tokenId = (tokenHash: string) => createHash('sha256').update(`orzen-token-id/1\n${tokenHash}`).digest('hex');

/// Self-signed for `key` (P-256), carrying `proof`. Node makes keys and signs but writes no
/// certificates, and this one is fixed but for its key and proof.
export function makeCertificate(key: KeyObject, publicKey: KeyObject, proof: TlsProof | null): string {
  const algorithm = sequence(oid('1.2.840.10045.4.3.2'));
  const name = sequence(set(sequence(tlv(0x06, COMMON_NAME), tlv(0x0c, Buffer.from('OrZen Host')))));
  const extensions = proof ? [tlv(0xa3, sequence(sequence(oid(PROOF_OID), tlv(0x04, Buffer.from(JSON.stringify(proof))))))] : [];
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f | 0x40;
  const body = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), algorithm, name,
    // Always good: who it is of is what is checked, and a machine's clock may be wrong.
    sequence(tlv(0x17, Buffer.from('200101000000Z')), tlv(0x18, Buffer.from('99991231235959Z'))),
    name, publicKey.export({ type: 'spki', format: 'der' }), ...extensions
  );
  const signed = sequence(body, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), sign('sha256', body, key)])));
  return `-----BEGIN CERTIFICATE-----\n${signed.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/// The machine a TLS certificate is of, by its proof: `signedBy` reads what one of the owner's keys
/// signed, told which others count with them. Null when it proves nothing.
export function provenHost(raw: Buffer, trusted: string[], signedBy: (key: string, signed: Signed) => unknown): CertificateBody | null {
  try {
    const certificate = new X509Certificate(raw);
    const proof = proofIn(raw);
    if (!proof || certificate.publicKey.asymmetricKeyType !== 'ec') return null;
    for (const key of withHandovers(trusted, proof.handovers, signedBy)) {
      const body = signedBy(key, proof.certificate) as CertificateBody | null;
      if (!body || (body as { kind?: unknown }).kind !== undefined || typeof body.hostId !== 'string' || typeof body.key !== 'string') continue;
      const statement = tlsStatement(body.hostId, tlsPoint(certificate.publicKey));
      const machine = { key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(body.key, 'base64').toString('base64url') }, format: 'jwk' } as const;
      return verify(null, statement, machine, Buffer.from(proof.signature, 'base64')) ? body : null;
    }
  } catch { /* not ours */ }
  return null;
}

/// Both keys signed a handover, so with either trusted the other is.
function withHandovers(trusted: string[], handovers: Handover[], signedBy: (key: string, signed: Signed) => unknown): string[] {
  const keys = trusted.map(raw);
  for (let grew = true; grew;) {
    grew = false;
    for (const handover of Array.isArray(handovers) ? handovers.slice(0, 32) : []) {
      const { from, to } = JSON.parse(handover.payload) as HandoverBody;
      const pair = [raw(from), raw(to)];
      if (keys.includes(pair[0]!) === keys.includes(pair[1]!)) continue;
      if (!signedBy(from, handover) || !signedBy(to, { payload: handover.payload, signature: handover.countersignature })) continue;
      keys.push(...pair.filter(key => !keys.includes(key)));
      grew = true;
    }
  }
  return keys;
}

const raw = (key: string) => Buffer.from(key, 'base64').toString('base64url');

/// Found by its identifier alone: what it says is worth only what its signatures are.
function proofIn(certificate: Buffer): TlsProof | null {
  const id = oid(PROOF_OID);
  const at = certificate.indexOf(id);
  if (at < 0) return null;
  let next = at + id.length;
  if (certificate[next++] !== 0x04) return null;
  let length = certificate[next++]!;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    length = certificate.readUIntBE(next, bytes);
    next += bytes;
  }
  return JSON.parse(certificate.subarray(next, next + length).toString()) as TlsProof;
}

function tlv(tag: number, content: Buffer): Buffer {
  const size = content.length;
  const bytes = size < 0x80 ? [size] : size < 0x100 ? [0x81, size] : size < 0x10000 ? [0x82, size >> 8, size & 0xff] : [0x83, size >> 16, size >> 8 & 0xff, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...bytes]), content]);
}

const sequence = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));

function oid(text: string): Buffer {
  const [first, second, ...rest] = text.split('.').map(BigInt);
  const bytes = [first! * 40n + second!, ...rest].flatMap(value => {
    const digits = [Number(value & 0x7fn)];
    for (let left = value >> 7n; left > 0n; left >>= 7n) digits.unshift(Number(left & 0x7fn) | 0x80);
    return digits;
  });
  return tlv(0x06, Buffer.from(bytes));
}
