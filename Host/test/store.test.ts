import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { ChangeSet } from '../src/contracts/records.ts';
import * as transitions from '../src/core/transitions/index.ts';
import { newId } from '../src/store/ids.ts';
import { Store } from '../src/store/store.ts';

function conversation(store: Store) {
  return store.write(tx => transitions.createConversation(tx, {
    title: '测试', kind: 'chat', cwd: '/tmp', agent: 'fake', model: null, effort: null, permissionMode: null,
    parentId: null, origin: { kind: 'user' }
  }));
}

test('one write stamps every changed record with one sequence number and publishes them together', () => {
  const store = new Store(':memory:');
  const published: ChangeSet[] = [];
  store.onChange(changes => published.push(changes));
  const created = conversation(store);
  const { turn, userItem } = store.write(tx => {
    const queued = transitions.queueTurn(tx, created.id, { text: '你好', attachments: [] }, { kind: 'user' });
    return transitions.startTurn(tx, queued.id, 'started');
  });
  assert.equal(published.length, 2);
  const second = published[1]!;
  assert.equal(second.seq, 2);
  assert.deepEqual(second.turns.map(row => row.id), [turn.id]);
  assert.deepEqual(second.items.map(row => row.id), [userItem.id]);
  assert.equal(second.conversations[0]?.status, 'running');
  assert.equal(store.seq, 2);
  assert.deepEqual(store.turn(turn.id), { ...turn, seq: 2 });
});

test('a failed write publishes nothing and leaves the sequence number unchanged', () => {
  const store = new Store(':memory:');
  let published = 0;
  store.onChange(() => { published += 1; });
  assert.throws(() => store.write(tx => {
    transitions.createConversation(tx, {
      title: 'x', kind: 'chat', cwd: '/tmp', agent: 'fake', model: null, effort: null, permissionMode: null, parentId: null, origin: { kind: 'user' }
    });
    throw new Error('中途失败');
  }));
  assert.equal(published, 0);
  assert.equal(store.seq, 0);
  assert.equal(store.conversations().length, 0);
});

test('items keep their order, changes after a sequence number include deletions, and long text is cut', () => {
  const store = new Store(':memory:');
  const created = conversation(store);
  const append = (text: string) => store.write(tx => transitions.appendItem(tx, {
    conversationId: created.id, turnId: null, kind: 'assistant', status: 'completed', data: { text }
  }));
  const [a, , c] = [append('a'), append('b'), append('x'.repeat(600 * 1024))];
  assert.equal((c!.data.text as string).length, 512 * 1024 + 1);
  const since = store.seq;
  store.write(tx => tx.putItem({ ...store.item(a!.id)!, deleted: true }));
  assert.deepEqual(store.recentItems(created.id, 10).map(item => item.position), [1, 2]);
  assert.deepEqual(store.itemsSince(created.id, since, 10).map(item => [item.id, item.deleted]), [[a!.id, true]]);
  assert.deepEqual(store.itemsAfter(created.id, 0, 10).map(item => item.position), [1, 2]);
});

test('reports with the same native ID merge into one item, and a new one goes under its parent', () => {
  const store = new Store(':memory:');
  const created = conversation(store);
  store.write(tx => transitions.recordItem(tx, created.id, null, { nativeId: 'task', kind: 'subagent', status: 'running', data: { tool: 'Task', input: {} } }));
  store.write(tx => transitions.recordItem(tx, created.id, null, {
    nativeId: 'sub-1', parentNativeId: 'task', kind: 'assistant', status: 'completed', data: { text: '子任务的回答' }
  }));
  const merged = store.write(tx => transitions.recordItem(tx, created.id, null, { nativeId: 'task', kind: 'subagent', status: 'completed', data: { output: '完成' } }));
  assert.deepEqual(merged.data, { tool: 'Task', input: {}, output: '完成' });
  assert.ok(merged.completedAt);
  assert.equal(store.itemByNativeId(created.id, 'sub-1')?.parentId, merged.id);
  assert.equal(store.conversation(created.id)?.preview, '');
});

test('an attachment a message refers to is kept however old it is; one no message refers to goes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orzen-store-'));
  const store = new Store(join(directory, 'host.sqlite'));
  const created = conversation(store);
  const old = new Date(Date.now() - 3 * 3600_000).toISOString();
  const attachment = (id: string) => ({
    id, name: `${id}.png`, mimeType: 'image/png', size: 3, path: `/tmp/${id}.png`, sha256: 'x', conversationId: created.id, createdAt: old
  });
  store.insertAttachment(attachment('sent'));
  store.insertAttachment(attachment('dropped'));
  store.write(tx => {
    const ref = { id: 'sent', name: 'sent.png', mimeType: 'image/png', size: 3 };
    const queued = transitions.queueTurn(tx, created.id, { text: '看图', attachments: [ref] }, { kind: 'user' });
    return transitions.startTurn(tx, queued.id, 'started');
  });
  assert.deepEqual((await store.unusedAttachments(new Date())).map(entry => entry.id), ['dropped']);
  store.close();
  rmSync(directory, { recursive: true });
});

test('an upload an app holds in a draft is kept until it has not said so for a while', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orzen-store-'));
  const store = new Store(join(directory, 'host.sqlite'));
  const created = conversation(store);
  const old = new Date(Date.now() - 3 * 3600_000).toISOString();
  for (const id of ['held', 'heldLongAgo', 'dropped']) {
    store.insertAttachment({ id, name: `${id}.png`, mimeType: 'image/png', size: 3, path: `/tmp/${id}.png`, sha256: id, conversationId: created.id, createdAt: old });
  }
  store.holdAttachments(['held', 'missing'], new Date());
  store.holdAttachments(['heldLongAgo'], new Date(Date.now() - 40 * 24 * 3600_000));
  const unused = await store.unusedAttachments(new Date(Date.now() - 3600_000), new Date(Date.now() - 30 * 24 * 3600_000));
  assert.deepEqual(unused.map(entry => entry.id).sort(), ['dropped', 'heldLongAgo']);
  store.close();
  rmSync(directory, { recursive: true });
});

test('IDs made in the same millisecond keep the order they were made in', () => {
  const ids = Array.from({ length: 5_000 }, () => newId());
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, ids.length);
});

test('a write that cannot begin, as when another process holds the database, leaves the next one free to go', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orzen-store-'));
  try {
    const path = join(directory, 'host.sqlite');
    const store = new Store(path);
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    assert.throws(() => store.write(() => 1), /locked/);
    other.exec('COMMIT');
    other.close();
    assert.equal(store.write(() => 2), 2, '不是“写入事务不能嵌套”');
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
