import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect as connectTcp, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHost } from '../src/app.ts';
import { freePort, TOKEN, temporaryDirectory, testConfig, waitFor } from './helpers.ts';

// 2026-12-19: Grok Build forwarded a cloud machine's Host to 127.0.0.1:8765 on the owner's Mac, where
// the Host listened on every address; macOS gave it the narrower address, and the app and every
// conversation's tools reached the cloud machine. Linux refuses that listen by itself.
const mac = process.platform === 'darwin';

const listen = (port: number) => new Promise<Server>((resolve, reject) => {
  const server = createServer(socket => socket.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 14\r\n\r\n{"id":"other"}'));
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});
const healthId = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as { id: string }).id;

test('a Host on every address keeps 127.0.0.1 at its port, and says when another program has it', { skip: !mac }, async () => {
  const directory = temporaryDirectory();
  const port = await freePort();
  const events: Array<{ event: string }> = [];
  const host = await startHost({ config: { ...testConfig(directory.path), bindAddress: '0.0.0.0', port }, agents: [], log: (event, data) => events.push({ event, ...data }) });
  try {
    await assert.rejects(listen(port).then(stray => void stray.close()), { code: 'EADDRINUSE' });
    const id = readFileSync(join(directory.path, 'host-id'), 'utf8');
    assert.equal(await healthId(port), id);
  } finally {
    await host.close();
    directory.remove();
  }

  const taken = await listen(port);
  const second = temporaryDirectory();
  const again = await startHost({ config: { ...testConfig(second.path), bindAddress: '0.0.0.0', port }, agents: [], log: (event, data) => events.push({ event, ...data }) });
  try {
    await waitFor(() => events.some(entry => entry.event === 'server.loopback.taken'));
    assert.equal(await healthId(port), 'other');
  } finally {
    taken.close();
    await again.close();
    second.remove();
  }
});

// An app asleep on 127.0.0.1 does not answer the Host's goodbye: closing cuts it off, as on the
// other address, or the old Host lingers past an update.
test('closing cuts off an app on 127.0.0.1 that does not say goodbye', { skip: !mac }, async () => {
  const directory = temporaryDirectory();
  const port = await freePort();
  const host = await startHost({ config: { ...testConfig(directory.path), bindAddress: '0.0.0.0', port }, agents: [], log: () => undefined });
  const socket = connectTcp(port, '127.0.0.1');
  let closed = false;
  try {
    let answer = '';
    socket.on('data', chunk => { answer += chunk.toString('latin1'); });
    socket.write(`GET /v2/socket HTTP/1.1\r\nhost: 127.0.0.1\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nauthorization: Bearer ${TOKEN}\r\n\r\n`);
    await waitFor(() => answer.startsWith('HTTP/1.1 101'));
    await host.close();
    closed = true;
    await waitFor(() => socket.destroyed || socket.readableEnded, 1_000);
  } finally {
    socket.destroy();
    if (!closed) await host.close();
    directory.remove();
  }
});

// The tools' address names the Host the conversation is on; another Host answering it says which
// it is, rather than "unknown session".
test('a tools request meant for another Host says which Host it reached', async () => {
  const directory = temporaryDirectory();
  const host = await startHost({ config: testConfig(directory.path), agents: [], log: () => undefined });
  try {
    const elsewhere = await fetch(`http://127.0.0.1:${host.port}/v2/mcp/token?host=another`, { method: 'POST', body: '{}' });
    assert.equal(elsewhere.status, 421);
    assert.match(((await elsewhere.json()) as { error: string }).error, /另一台主机“test-mac”/);
    const own = readFileSync(join(directory.path, 'host-id'), 'utf8');
    const here = await fetch(`http://127.0.0.1:${host.port}/v2/mcp/token?host=${own}`, { method: 'POST', body: '{}' });
    assert.equal(here.status, 404);
  } finally {
    await host.close();
    directory.remove();
  }
});
