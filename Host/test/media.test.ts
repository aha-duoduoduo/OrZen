import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { media } from '../src/extensions/media/index.ts';
import { FakeDriver, TOKEN, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let agent: FakeDriver;

beforeEach(async () => {
  directory = temporaryDirectory();
  agent = new FakeDriver('fake');
  host = await testHost(directory.path, [agent], [media()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

async function run(text: string, write: (cwd: string) => void = () => undefined): Promise<string> {
  const sent = await host.service.send({ requestId: `r${Math.random()}`, from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: 'go' });
  write(host.store.conversation(sent.conversationId)!.cwd);
  const session = await waitFor(() => agent.latest);
  session.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text } });
  session.end();
  return sent.conversationId;
}

test('a kept file plays by parts, as a player asks for it', async () => {
  const id = await run('![声音](a.wav)', cwd => writeFileSync(join(cwd, 'a.wav'), '0123456789'));
  const item = await waitFor(() => host.store.recentItems(id, 20).find(entry => Array.isArray(entry.data.media)));
  const [file] = item.data.media as { id: string }[];
  const address = `http://127.0.0.1:${host.port}/v2/attachments/${file!.id}?token=${TOKEN}`;
  const part = await fetch(address, { headers: { range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await part.text(), '2345');
  assert.equal(await (await fetch(address, { headers: { range: 'bytes=-3' } })).text(), '789');
  assert.equal((await fetch(address, { headers: { range: 'bytes=20-' } })).status, 416);
  assert.equal(await (await fetch(address)).text(), '0123456789');
});

test('the same bytes shown twice are one copy, which a sweep keeps while an item shows it', async () => {
  const id = await run('![a](a.png)\n\n![b](b.png)', cwd => {
    writeFileSync(join(cwd, 'a.png'), 'same');
    writeFileSync(join(cwd, 'b.png'), 'same');
  });
  const item = await waitFor(() => host.store.recentItems(id, 20).find(entry => Array.isArray(entry.data.media)));
  const kept = item.data.media as { id: string; source: string }[];
  assert.deepEqual(kept.map(entry => entry.source), ['a.png', 'b.png']);
  assert.equal(kept[0]!.id, kept[1]!.id);
  assert.deepEqual(await host.store.unusedAttachments(new Date(Date.now() + 1000)), []);
});
