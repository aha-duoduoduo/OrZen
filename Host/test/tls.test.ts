import assert from 'node:assert/strict';
import { createHash, randomUUID, X509Certificate, type KeyObject } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer as createPlainServer, type IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { createServer, connect as connectTcp, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { connect as connectTls, createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { startHost, type Host } from '../src/app.ts';
import { front } from '../src/server/front.ts';
import { MachineIdentity } from '../src/server/machines/identity.ts';
import { tlsPoint, tokenId, tokenProof } from '../src/server/tls.ts';
import { Store } from '../src/store/store.ts';
import { packageVersion } from '../src/server/version.ts';
import { enrollMachines, freePort, machineConfig, ownerKey, revocation, signedBy, temporaryDirectory, TOKEN, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
const running = new Set<Host>();

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  for (const host of running) await host.close();
  running.clear();
  directory.remove();
});

const FIXTURE = join(import.meta.dirname, '../protocol/fixtures/host-tls.json');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

async function machine(name: string): Promise<Host> {
  const config = await machineConfig(join(directory.path, name), name);
  const host = await startHost({ config: { ...config, routes: [`wss://127.0.0.1:${config.port}`] }, agents: [], log: () => undefined, version: packageVersion() });
  running.add(host);
  return host;
}

function secured(port: number): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => resolve(socket));
    socket.once('error', reject);
  });
}

async function certificateOf(port: number): Promise<Buffer> {
  const socket = await secured(port);
  assert.equal(socket.getProtocol(), 'TLSv1.3');
  const { raw } = socket.getPeerCertificate();
  socket.destroy();
  return raw;
}

async function ask(port: number, path: string, body?: unknown): Promise<{ status: number; body: any; point: string }> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const asked = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', rejectUnauthorized: false, agent: false }, resolve);
    asked.once('error', reject);
    asked.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const point = tlsPoint(new X509Certificate((response.socket as TLSSocket).getPeerCertificate().raw).publicKey);
  let text = '';
  for await (const chunk of response) text += String(chunk);
  return { status: response.statusCode!, body: JSON.parse(text), point };
}

const online = (host: Host, other: Host) => waitFor(() => host.machines.find(other.info.id)?.online, 10_000);

// The apps read the same file (`HostTrustTests.swift`): what a Host writes in its certificate is
// what they look for, or no app connects over the network any more.
test('what a certificate says of its Host is as the shared sample has it', () => {
  if (process.env.UPDATE_FIXTURES === '1') writeFileSync(FIXTURE, `${JSON.stringify(sample(), null, 2)}\n`);
  const { owner, formerOwner, hostId, certificate, handedOver, unenrolled, token } = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const store = new Store(join(directory.path, 'sample.sqlite'), () => null);
  const reader = new MachineIdentity(store, 'reader');
  const reads = (trusted: string, raw: string) => {
    store.write(tx => tx.setState('machines', '', 'owner', trusted));
    return new MachineIdentity(store, 'reader').isTlsOf(hostId, Buffer.from(raw, 'base64'));
  };
  assert.equal(reader.owner, null);
  assert.equal(reads(owner, certificate), true);
  assert.equal(reads(formerOwner, certificate), false);
  assert.equal(reads(formerOwner, handedOver), true, '两把密钥都签过的移交');
  assert.equal(reads(owner, handedOver), true);
  assert.equal(reads(owner, unenrolled), false);
  const point = tlsPoint(new X509Certificate(Buffer.from(unenrolled, 'base64')).publicKey);
  assert.equal(token.id, tokenId(digest(token.token)));
  assert.equal(token.proof, tokenProof(digest(token.token), hostId, token.nonce, point));
  store.close();
});

function sample() {
  const store = new Store(join(directory.path, 'made.sqlite'), () => null);
  const hostId = 'host-sample';
  const [owner, former] = [ownerKey(), ownerKey()];
  const identity = new MachineIdentity(store, hostId);
  const der = () => new X509Certificate(identity.tls().cert).raw.toString('base64');
  const enroll = (by: { key: string; privateKey: KeyObject }) =>
    identity.enroll(by.key, signedBy(by.privateKey, { hostId, name: '样例主机', key: identity.key, issuedAt: '2026-12-27T00:00:00.000Z' }));
  const unenrolled = der();
  enroll(owner);
  const certificate = der();
  enroll(former);
  const handover = signedBy(former.privateKey, { from: former.key, to: owner.key, at: '2026-12-27T00:00:00.000Z' });
  assert.ok(identity.handover({ ...handover, countersignature: signedBy(owner.privateKey, JSON.parse(handover.payload)).signature }));
  const handedOver = der();
  const nonce = 'bm9uY2Utb2YtdGhlLXNhbXBsZQ';
  const token = { token: 'sample-token', nonce, id: tokenId(digest('sample-token')), proof: tokenProof(digest('sample-token'), hostId, nonce, identity.tlsPoint) };
  store.close();
  return { owner: owner.key, formerOwner: former.key, hostId, certificate, handedOver, unenrolled, token };
}

test('a Host proves by its certificate whose it is once enrolled, keeps its key, and proves nothing after it is taken out', async () => {
  const [a, b] = [await machine('A'), await machine('B')];
  const before = await certificateOf(b.port);
  assert.equal(a.machines.identity.isTlsOf(b.info.id, before), false);
  enrollMachines([a, b]);
  const enrolled = await certificateOf(b.port);
  assert.equal(a.machines.identity.isTlsOf(b.info.id, enrolled), true);
  assert.equal(a.machines.identity.isTlsOf(a.info.id, enrolled), false, '是 B，不是 A');
  assert.deepEqual(new X509Certificate(enrolled).publicKey.export({ format: 'jwk' }), new X509Certificate(before).publicKey.export({ format: 'jwk' }));

  await Promise.all([online(a, b), online(b, a)]);
  // An update comes from another machine so (`updates.ts`): B has no source to give, and says it.
  assert.equal((await a.machines.fetch(b.info.id, '/v2/update-bundle')).status, 404);
  await assert.rejects(a.machines.fetch(b.info.id, '/v2/update-bundle', AbortSignal.abort()), { name: 'AbortError' });
  const taken = revocation(a, b.info.id);
  a.machines.revoke(taken);
  assert.equal(a.machines.identity.isTlsOf(b.info.id, enrolled), false, '移除以后，旧证书也不算数');
  b.machines.revoke(taken);
  assert.equal(new X509Certificate(await certificateOf(b.port)).raw.includes(Buffer.from('signature')), false);
});

test('a Host does not speak to another machine that answers at a route of one of its own', async () => {
  const [a, b, stranger] = [await machine('A'), await machine('B'), await machine('S')];
  enrollMachines([stranger]);
  enrollMachines([a, b]);
  await online(a, b);
  const port = b.port;
  await b.close();
  running.delete(b);
  let said = 0;
  const { key, cert } = stranger.machines.identity.tls();
  const pretender = createTlsServer({ key, cert }, socket => {
    socket.on('data', () => { said += 1; });
    socket.on('error', () => {});
  });
  let met = 0;
  pretender.on('connection', () => { met += 1; });
  await new Promise<void>(resolve => pretender.listen(port, '127.0.0.1', resolve));
  try {
    await waitFor(() => met >= 2, 15_000);
    assert.equal(said, 0, '核对不过，什么都不说');
    assert.equal(a.machines.find(b.info.id)?.online, false);
  } finally {
    pretender.close();
  }
});

test('a Host shows it knows a token without being given it, bound to the key of the connection', async () => {
  const host = await machine('A');
  const nonce = randomUUID();
  const { status, body, point } = await ask(host.port, '/v2/prove', { nonce, token: tokenId(digest(TOKEN)) });
  assert.equal(status, 200);
  assert.deepEqual(body, { hostId: host.info.id, proof: tokenProof(digest(TOKEN), host.info.id, nonce, point) });
  assert.equal((await ask(host.port, '/v2/prove', { nonce, token: tokenId(digest('another')) })).status, 403);
});

// What crosses the network in the clear is what this was made to end.
test('plain HTTP from another machine gets no answer but that it needs an update', async () => {
  let served = 0;
  const plain = createPlainServer((_request, response) => {
    served += 1;
    response.end('{}');
  });
  const accept = front(plain, createTlsServer({}) as never);
  let from = '192.168.0.77';
  const server = createServer((socket: Socket) => {
    Object.defineProperty(socket, 'remoteAddress', { value: from });
    accept(socket);
  });
  const port = await freePort();
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  const answer = () => new Promise<string>((resolve, reject) => {
    const socket = connectTcp(port, '127.0.0.1');
    let text = '';
    socket.on('data', chunk => { text += String(chunk); });
    socket.once('end', () => { socket.destroy(); resolve(text); });
    socket.once('error', reject);
    socket.write('GET /healthz HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n');
  });
  try {
    assert.match(await answer(), /^HTTP\/1\.1 426 [\s\S]*需要更新/);
    assert.equal(served, 0);
    from = '127.0.0.1';
    assert.match(await answer(), /^HTTP\/1\.1 200 /);
  } finally {
    server.close();
  }
});
