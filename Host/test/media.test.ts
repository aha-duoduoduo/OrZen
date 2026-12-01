import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { inlineMedia } from '../src/agents/tools.ts';
import { media } from '../src/extensions/media/index.ts';
import { mediaSources } from '../src/extensions/media/sources.ts';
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

test('what an answer shows is copied, and stays as it was when the file changes', async () => {
  const id = await run('看这里：\n\n![演示](demo.mp4)\n\n`shot.png`\n\n改动在 `src/a.png` 里。', cwd => {
    writeFileSync(join(cwd, 'demo.mp4'), 'first');
    writeFileSync(join(cwd, 'shot.png'), 'picture');
  });
  const item = await waitFor(() => host.store.recentItems(id, 20).find(entry => entry.kind === 'assistant' && Array.isArray(entry.data.media)));
  const kept = item.data.media as { id: string; source: string; mimeType: string; size: number }[];
  assert.deepEqual(kept.map(entry => [entry.source, entry.mimeType, entry.size]), [['demo.mp4', 'video/mp4', 5], ['shot.png', 'image/png', 7]]);
  writeFileSync(join(host.store.conversation(id)!.cwd, 'demo.mp4'), 'changed');
  assert.equal(readFileSync(host.store.attachment(kept[0]!.id)!.path, 'utf8'), 'first');
});

test('an answer in a chat that names a file from inside outputs/ keeps it too', async () => {
  const id = await run('![封面](png/1-cover.png)\n\n![不在](png/2-missing.png)', cwd => {
    mkdirSync(join(cwd, 'outputs', 'png'), { recursive: true });
    writeFileSync(join(cwd, 'outputs', 'png', '1-cover.png'), 'cover');
  });
  const item = await waitFor(() => host.store.recentItems(id, 20).find(entry => entry.kind === 'assistant' && Array.isArray(entry.data.media)));
  assert.deepEqual((item.data.media as { source: string; size: number }[]).map(entry => [entry.source, entry.size]), [['png/1-cover.png', 5]]);
});

test("a turn's word to the user keeps what it shows, wherever the file is, and the copies stay", async () => {
  const outside = temporaryDirectory();
  try {
    writeFileSync(join(outside.path, 'footer.png'), 'footer');
    const sent = await host.service.send({ requestId: 'alert', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: 'go' });
    const session = await waitFor(() => agent.latest);
    host.service.alertTurn(sent.conversationId, `页脚效果：\n\n![电脑宽度](${join(outside.path, 'footer.png')})\n\n![不在](${join(outside.path, 'gone.png')})`);
    session.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '好' } });
    session.end();
    const turn = await waitFor(() => host.store.conversationTurns(sent.conversationId).find(entry => entry.alertMedia));
    assert.deepEqual(turn.alertMedia!.map(entry => [entry.source, entry.size]), [[join(outside.path, 'footer.png'), 6]]);
    assert.deepEqual(await host.store.unusedAttachments(new Date(Date.now() + 1000)), [], '写给用户的话用着的副本不清理');
  } finally {
    outside.remove();
  }
});

test('the words to the user of turns that ended before are looked at once after the start', async () => {
  const outside = temporaryDirectory();
  try {
    writeFileSync(join(outside.path, 'mobile.png'), 'mobile');
    const sent = await host.service.send({ requestId: 'old', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: 'go' });
    const session = await waitFor(() => agent.latest);
    session.end();
    await waitFor(() => host.store.conversationTurns(sent.conversationId).every(entry => entry.status === 'completed'));
    // As a turn that ended before alerts kept their media: its word set, nothing kept.
    const [turn] = host.store.conversationTurns(sent.conversationId);
    host.store.write(tx => tx.putTurn({ ...turn!, alert: `![手机宽度](${join(outside.path, 'mobile.png')})` }));
    await host.close();
    host = await testHost(directory.path, [agent], [media({ earlierAlertsMs: 10 })]);
    const kept = await waitFor(() => host.store.conversationTurns(sent.conversationId)[0]?.alertMedia);
    assert.deepEqual(kept.map(entry => entry.size), [6]);
  } finally {
    outside.remove();
  }
});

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

test('a picture a tool hands back is kept as a copy, not in the record', async () => {
  const sent = await host.service.send({ requestId: 'r', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: 'go' });
  const session = await waitFor(() => agent.latest);
  session.emit({ type: 'item', nativeId: 't1', kind: 'tool', status: 'completed', data: { output: 'done' }, inlineMedia: [{ mimeType: 'image/png', data: Buffer.from('png').toString('base64') }] });
  const item = await waitFor(() => host.store.recentItems(sent.conversationId, 20).find(entry => Array.isArray(entry.data.media)));
  assert.equal(JSON.stringify(item.data).includes(Buffer.from('png').toString('base64')), false);
  const [kept] = item.data.media as { id: string; name: string; source: null }[];
  assert.deepEqual([kept!.name, kept!.source], ['image-1.png', null]);
  assert.equal(readFileSync(host.store.attachment(kept!.id)!.path, 'utf8'), 'png');
  session.end();
});

test('a preview and a title read what an image shows by its name, not where it is', async () => {
  const id = await run('好了：![演示](/very/long/path/demo.mp4)', cwd => writeFileSync(join(cwd, 'x'), 'x'));
  const conversation = await waitFor(() => (host.store.conversation(id)!.preview ? host.store.conversation(id) : null));
  assert.equal(conversation!.preview, '好了：演示');
  const titled = await host.service.send({ requestId: 't', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '![](/a/b/shot.png) 看看' });
  assert.equal(host.store.conversation(titled.conversationId)!.title, 'shot.png 看看');
});

test('sources are images anywhere and whole lines naming media, never code or a sentence', () => {
  assert.deepEqual(mediaSources([
    '开头 ![图](a.png) 结尾', '![带空格](</x y/b.mov>)', '/tmp/c.mp4', '- `d.jpg`', '截图：e.png', '[录音](f.m3a)', '[录音](g.mp3)',
    '改了 `h.png` 这个文件', 'README.md', '```', '![代码](i.png)', '/tmp/j.png', '```'
  ].join('\n')), ['a.png', '/x y/b.mov', '/tmp/c.mp4', 'd.jpg', 'e.png', 'g.mp3']);
});

test('media in a tool result come out in the shapes each agent gives them', () => {
  assert.deepEqual(inlineMedia([{ type: 'text', text: 'x' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }]), [{ mimeType: 'image/png', data: 'AA' }]);
  assert.deepEqual(inlineMedia({ content: [{ type: 'audio', data: 'BB', mimeType: 'audio/wav' }] }), [{ mimeType: 'audio/wav', data: 'BB' }]);
  assert.deepEqual(inlineMedia([{ type: 'inputImage', imageUrl: 'data:image/jpeg;base64,CC' }]), [{ mimeType: 'image/jpeg', data: 'CC' }]);
});
