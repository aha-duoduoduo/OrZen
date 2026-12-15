import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Section } from '../src/contracts/sections.ts';
import * as transitions from '../src/core/transitions/index.ts';
import { outline, sectionMethods } from '../src/server/sections.ts';
import { SCHEMA_VERSION } from '../src/store/database.ts';
import { Store } from '../src/store/store.ts';

// An app holds a conversation by its sections: one left out, given twice or out of date would be
// missing from the screen, or wrong there, without anything saying so.

const USER = { kind: 'user' } as const;

function conversation(store: Store): string {
  return store.write(tx => transitions.createConversation(tx, {
    title: '测试', kind: 'chat', cwd: '/tmp', agent: 'fake', model: null, effort: null, permissionMode: null, parentId: null, origin: USER
  })).id;
}

function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

function begin(store: Store, id: string, text = '问题'): string {
  return store.write(tx => transitions.startTurn(tx, transitions.queueTurn(tx, id, { text, attachments: [] }, USER).id, 'started')).turn.id;
}

const add = (store: Store, id: string, turnId: string | null, kind: string, data: Record<string, unknown>, more: { status?: 'completed' | 'running' | 'answered'; parentId?: string } = {}) =>
  store.write(tx => transitions.appendItem(tx, { conversationId: id, turnId, kind: kind as 'command', status: (more.status ?? 'completed') as 'completed', data, parentId: more.parentId ?? null }));

const end = (store: Store, turnId: string) => store.write(tx => tx.putTurn({ ...tx.read.turn(turnId)!, status: 'completed', completedAt: new Date().toISOString() }));

/// A turn of `steps` steps with words between, some with steps of their own.
function turn(store: Store, id: string, steps: number, next: (below: number) => number): string {
  const turnId = begin(store, id, '第几个问题\n'.repeat(1 + next(3)));
  for (let step = 0; step < steps; step += 1) {
    const kind = next(10);
    if (kind < 3) add(store, id, turnId, 'assistant', { text: `说明 ${step}`, ...(next(2) ? { phase: 'commentary' } : {}) });
    else if (kind === 3) {
      const agent = add(store, id, turnId, 'subagent', { prompt: '查一下' });
      for (let inner = 0; inner < next(5); inner += 1) add(store, id, turnId, 'command', { command: 'ls' }, { parentId: agent.id });
    } else if (kind === 4) add(store, id, null, 'x.test.note', { text: '插一句' });
    else if (kind === 5) {
      const call = add(store, id, turnId, 'tool', { tool: 'Bash' });
      add(store, id, turnId, 'request', { request: 'permission', toolItemId: call.id, answer: { decision: next(2) ? 'allow' : 'deny' } }, { status: 'answered' });
    } else add(store, id, turnId, kind === 6 ? 'file_change' : 'command', kind === 6 ? { changes: [{ path: `/a/${next(9)}`, diff: '+a\n-b' }] } : { command: 'ls' });
  }
  if (next(4)) add(store, id, turnId, 'assistant', { text: '好了。' });
  end(store, turnId);
  return turnId;
}

/// Every item at the top, once, in the section of its turn; and the counts of a section as they
/// are when it is counted afresh.
async function check(store: Store, id: string, sections?: Section[]) {
  const { sections: cut } = await outline(store, id);
  if (sections) assert.deepEqual(sections, cut, 'what came bit by bit is what there is');
  const whole = store.conversationItems(id).filter(item => !item.deleted && !item.parentId);
  const given = cut.flatMap(section => store.sections.content(id, section.start)!.items);
  assert.deepEqual(given.map(item => item.id).sort(), whole.map(item => item.id).sort());
  const at = new Map(cut.flatMap((section, index) => store.sections.content(id, section.start)!.items.map(item => [item.id, index] as const)));
  for (const [index, section] of cut.entries()) {
    const content = store.sections.content(id, section.start)!;
    assert.equal(content.items[0]!.position, section.start);
    assert.equal(content.items.length, section.items);
    assert.ok(section.seq >= Math.max(...content.items.map(item => item.seq), ...content.turns.map(entry => entry.seq)));
    // What it shows of its turns' other parts is read again once that changed.
    assert.ok(section.seq >= Math.max(0, ...content.around.map(item => item.seq)), `around ${index}`);
    // A turn in several sections has them one after another, and each says so.
    for (const turnId of new Set(content.items.flatMap(item => item.turnId ?? []))) {
      const all = whole.filter(item => item.turnId === turnId).map(item => at.get(item.id)!);
      assert.equal(section.parts.some(part => part.turnId === turnId), new Set(all).size > 1, `${turnId} in ${index}`);
      if (new Set(all).size > 1) {
        const needed = whole.filter(item => item.turnId === turnId && ['user', 'request', 'subagent', 'error'].includes(item.kind)).map(item => item.id);
        const held = new Set([...content.items, ...content.around].map(item => item.id));
        assert.ok(needed.every(entry => held.has(entry)));
      }
    }
  }
  // One taken back is told of by the section it was in.
  for (const item of store.conversationItems(id).filter(item => item.deleted && !item.parentId)) {
    const start = store.sections.startOf(id, item.position, item.turnId);
    assert.ok(cut.find(section => section.start === start)!.seq >= item.seq);
  }
  return cut;
}

test('sections hold every item once as a conversation grows, changes behind and loses items', async () => {
  for (const seed of [1, 2, 3]) {
    const store = new Store(':memory:');
    const next = random(seed), id = conversation(store);
    let known: { epoch: string; since: number } | undefined, held: Section[] = [];
    const turns: string[] = [];
    for (let round = 0; round < 60; round += 1) {
      turns.push(turn(store, id, next(12) === 0 ? 380 : next(14), next));
      const items = store.conversationItems(id);
      const any = items[next(items.length)]!;
      switch (next(5)) {
        case 0: store.write(tx => tx.putItem({ ...any, deleted: true })); break;
        case 1: store.write(tx => tx.putItem({ ...any, data: { ...any.data, text: '改过了' } })); break;
        case 2: add(store, id, turns[next(turns.length)]!, 'x.checkpoints.turn', { files: [] }); break;
        case 3: store.write(tx => tx.putTurn({ ...tx.read.turn(turns[next(turns.length)]!)!, reverted: { at: '', by: USER } })); break;
        default: break;
      }
      const patch = await outline(store, id, known);
      held = [...(patch.epoch === known?.epoch ? held.slice(0, patch.keep) : []), ...patch.sections];
      known = { epoch: patch.epoch, since: patch.seq };
      if (round % 10 === 9) await check(store, id, held);
    }
    assert.ok(held.some(section => section.parts.length), 'a long turn is cut into parts');
    assert.ok(Math.max(...held.map(section => section.items)) < 220);
    store.close();
  }
});

// An app searches, and pages through pictures, only in the sections these name: one left out hides
// what it holds, and nothing says so.
test('what is looked for in the sections not given is found in each that has it', async () => {
  const store = new Store(':memory:');
  const next = random(5), id = conversation(store), methods = sectionMethods(store);
  for (let round = 0; round < 120; round += 1) {
    const turnId = turn(store, id, next(20), next);
    if (round % 40 === 3) add(store, id, turnId, 'assistant', { text: '先看 **目标** `词语`，再看[说明](https://example.com)。' });
    if (round % 40 === 9) add(store, id, turnId, 'assistant', { text: '图在这里：/tmp/a.PNG' });
    if (round === 50) add(store, id, turnId, 'notice', { text: '目标 词语，再看说明' });
    if (round === 90) add(store, id, turnId, 'request', { request: 'plan', plan: '目标 词语，再看说明' }, { status: 'answered' });
    if (round % 40 === 20) store.write(tx => tx.putItem({ ...store.conversationItems(id).findLast(item => item.kind === 'user')!, data: { text: '看', attachments: [{ id: 'a', name: 'a.png' }] } }));
  }
  const cut = (await outline(store, id)).sections;
  const having = (test: (text: string, data: Record<string, unknown>) => boolean) =>
    cut.filter(section => store.sections.content(id, section.start)!.items.some(item => test(String(item.data.text ?? ''), item.data))).map(section => section.start);
  const words = await methods['conversation.find']({ id, text: '目标 词语，再看说明' });
  assert.deepEqual(words.starts, having((text, data) => `${text}${data.plan}`.includes('目标')));
  assert.equal(words.starts.length, 5);
  assert.deepEqual((await methods['conversation.media']({ id })).starts, having((text, data) => text.includes('.PNG') || Array.isArray(data.attachments) && data.attachments.length > 0));
  // All that was sent, in pages, newest first.
  const sent = store.conversationItems(id).filter(item => item.kind === 'user' && !item.deleted).map(item => item.id).reverse(), listed: string[] = [];
  for (let before = Number.MAX_SAFE_INTEGER; ;) {
    const { prompts } = methods['conversation.prompts']({ id, before, limit: 50 });
    if (!prompts.length) break;
    listed.push(...prompts.map(prompt => prompt.id));
    before = prompts.at(-1)!.position;
  }
  assert.deepEqual(listed, sent);
  store.close();
});

test('a lost or unreadable index is made again, and other work runs while it is', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'orzen-sections-'));
  try {
    const path = join(folder, 'host.sqlite');
    let store = new Store(path);
    const id = conversation(store), next = random(7);
    for (let round = 0; round < 80; round += 1) turn(store, id, 10, next);
    const first = await check(store, id);
    store.close();
    for (const harm of ["UPDATE sections SET data = '{' WHERE start = 0", 'DELETE FROM sections WHERE start = -1', "UPDATE sections SET data = '{\"version\":0}' WHERE start = -1"]) {
      const db = new DatabaseSync(path);
      db.exec(harm);
      db.close();
      store = new Store(path);
      assert.equal(store.sections.outline(id, store.seq), null);
      let between = 0, going = true;
      const other = (async () => { while (going) { between += 1; await new Promise(resolve => setImmediate(resolve)); } })();
      const again = await check(store, id);
      going = false;
      await other;
      assert.ok(between > 3);
      assert.deepEqual(again.map(section => section.start), first.map(section => section.start));
      store.close();
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('a database from before sections keeps its conversations, also when its upgrade was cut short', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'orzen-upgrade-'));
  try {
    const path = join(folder, 'host.sqlite');
    let store = new Store(path);
    const id = conversation(store), next = random(11);
    for (let round = 0; round < 30; round += 1) turn(store, id, 8, next);
    const items = store.conversationItems(id);
    store.close();
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE sections; DROP INDEX items_parent; DROP INDEX items_turn_top; DROP INDEX items_subagents; PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.close();
    // Killed within the upgrade, the table made and nothing committed.
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(path)});
      db.exec('BEGIN IMMEDIATE; CREATE TABLE sections (conversation_id TEXT); CREATE INDEX items_parent ON items (parent_id)');
      console.log('in'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise(resolve => child.stdout.once('data', resolve));
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    store = new Store(path);
    assert.deepEqual(store.conversationItems(id), items);
    await check(store, id);
    store.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('a conversation deleted while it is being cut leaves no sections', async () => {
  const store = new Store(':memory:');
  const next = random(9), id = conversation(store);
  for (let round = 0; round < 60; round += 1) turn(store, id, 12, next);
  const asked = outline(store, id);
  store.write(tx => transitions.deleteConversations(tx, [id]));
  await assert.rejects(asked, /对话不存在/);
  assert.equal(store.sections.outline(id, store.seq), null);
  store.close();
});
