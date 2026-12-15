import { test } from 'node:test';
import * as transitions from '../src/core/transitions/index.ts';
import { outline, wireOutline } from '../src/server/sections.ts';
import { wireItem } from '../src/server/wire.ts';
import { Store } from '../src/store/store.ts';
import { check, stable } from './fixtures.ts';

// A conversation of every kind of turn and how it is cut, for the apps' tests: the rows of the
// sections an app holds have to be those the whole conversation has, with the Host's counts of the
// steps it does not hold (`SectionsTests` in OrZenKit).

const USER = { kind: 'user' } as const;

test('a conversation and its sections match the shared fixture', async () => {
  const store = new Store(':memory:');
  let state = 5;
  const next = (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const id = store.write(tx => transitions.createConversation(tx, {
    title: '测试', kind: 'chat', cwd: '/tmp', agent: 'fake', model: null, effort: null, permissionMode: null, parentId: null, origin: USER
  })).id;
  const add = (turnId: string | null, kind: string, data: Record<string, unknown>, status = 'completed', parentId: string | null = null) =>
    store.write(tx => transitions.appendItem(tx, { conversationId: id, turnId, kind: kind as 'command', status: status as 'completed', data, parentId }));
  const other = (index: number) => ({ kind: 'agent', conversationId: `other-${index}` });

  const step = (turnId: string, index: number) => {
    switch (next(22)) {
      case 0: case 1: case 2: return add(turnId, 'assistant', { text: next(3) ? `说明 ${index}` : `## 标题 ${index}\n\n- 一\n- 二`, phase: 'commentary' });
      case 3: return add(turnId, 'assistant', { text: `第 ${index} 步的结论。` });
      case 4: {
        const agent = add(turnId, 'subagent', { prompt: '查一下', description: '检查' });
        for (let inner = 0; inner < next(4); inner += 1) add(turnId, 'command', { command: 'ls' }, 'completed', agent.id);
        return agent;
      }
      case 5: return add(null, 'x.test.note', { text: '插一句', display: { title: '提示', text: '插一句' } });
      case 6: case 7: {
        const call = add(turnId, 'command', { command: `make ${index}` });
        add(turnId, 'request', { request: 'permission', toolItemId: call.id, answer: { decision: next(2) ? 'allow' : 'deny', message: '先别' } }, 'answered');
        return call;
      }
      case 8: {
        const plan = add(turnId, 'plan', { text: '# 计划', plan: '# 计划\n\n做两件事' });
        add(turnId, 'request', { request: 'plan', answer: { decision: next(2) ? 'allow' : 'deny' } }, 'answered');
        return plan;
      }
      case 9: return add(turnId, 'user', { text: `补充一句 ${index}` });
      case 10: return add(turnId, 'reasoning', { text: next(2) ? '想一想' : '' });
      case 11: return add(turnId, 'file_change', { input: { file_path: '/tmp/a', old_string: 'a\nb\nc', new_string: 'a\nx\ny\nc' }, changes: [{ path: `/tmp/${next(5)}`, kind: 'update' }] });
      case 12: case 13: return add(turnId, 'file_change', { changes: [{ path: `/tmp/${next(9)}`, kind: 'update', diff: '--- a\n+++ b\n+a\n+c\n-b' }] }, next(4) ? 'completed' : 'failed');
      case 14: return add(turnId, 'notice', { text: next(3) ? '已经切换模型' : '已停止' });
      case 15: return add(turnId, 'tool', { tool: next(2) ? 'ToolSearch' : 'WebThing', name: 'something' });
      case 16: return add(turnId, 'x.relay.sent', { text: '请看一下', awaiting: true, display: { title: '已发给', text: '那边', conversation: 'other-1' } }, next(2) ? 'completed' : 'running');
      default: return add(turnId, next(2) ? 'command' : 'search', { command: `echo ${index}`, tool: 'Bash', pattern: 'x' });
    }
  };

  // What an app following it all along is told of the sections, and how far the items had come.
  const grown: { items: number; outline: ReturnType<typeof wireOutline> }[] = [];
  let known: { epoch: string; since: number } | undefined;
  const note = async () => {
    const patch = await outline(store, id, known);
    known = { epoch: patch.epoch, since: patch.seq };
    grown.push({ items: store.conversationItems(id).length, outline: wireOutline(patch) });
  };
  for (let round = 0; round < 110; round += 1) {
    if (round % 9 === 8) await note();
    const kind = next(16), exchange = kind < 7, schedule = kind === 7;
    const turnId = store.write(tx => transitions.startTurn(tx, transitions.queueTurn(tx, id, { text: `问题 ${round}`, attachments: [] }, USER).id, 'started')).turn.id;
    const message = store.turnItems(turnId, 'user')[0]!;
    if (exchange || schedule) {
      const from = exchange ? other(next(3)) : { kind: 'automation' };
      store.write(tx => tx.putItem({ ...message, data: { ...message.data, from } }));
    }
    if (next(6) === 0) add(turnId, 'user', { text: '还有一条', ...(exchange ? { from: other(next(3)) } : {}) });
    const steps = round % 27 === 9 ? 330 : next(5) ? next(12) : 0;
    for (let index = 0; index < steps; index += 1) {
      step(turnId, index);
      if (index % 60 === 59) await note();
    }
    if (exchange && next(3) === 0) add(turnId, 'tool', { tool: 'mcp__orzen__conversation_reply', name: 'conversation_reply' });
    const failed = next(14) === 0;
    if (failed) add(turnId, 'error', { text: '断了' }, 'failed');
    else if (next(6)) add(turnId, 'assistant', { text: next(2) ? '好了，都在这里。' : 'Everything is done and the checks passed, see above.' });
    else if (next(2)) add(turnId, 'notice', { text: '没有可做的' });
    if (next(9) === 0) add(turnId, 'user', { text: '最后一句' });
    store.write(tx => tx.putTurn({
      ...tx.read.turn(turnId)!, status: failed ? 'failed' : next(12) === 0 ? 'interrupted' : 'completed', agent: next(12) === 0 ? 'other' : 'fake',
      model: ['small', 'large'][Math.floor(round / 17) % 2]!, durationMs: 1000, completedAt: new Date().toISOString(),
      ...(exchange ? { ext: { relay: { kind: next(2) ? 'message' : 'reply' } } } : schedule && next(2) ? { ext: { automation: { reason: 'scheduled', nothingNew: true } } } : {}),
      ...(exchange && next(4) === 0 ? { alert: '告诉你一声：\n\n完成了。' } : {}),
      ...([30, 31, 32, 60].includes(round) ? { reverted: { at: '', by: USER } } : {})
    } as never));
    if (next(8) === 0) add(null, 'x.relay.settings', { text: '把模型改成大的', byTitle: '协调' });
    if (next(3) === 0) {
      const before = store.conversationTurns(id)[Math.max(0, round - next(3))]!;
      add(before.id, 'x.checkpoints.turn', { total: 2, files: [{ path: 'a', added: 1, removed: 2 }, { path: 'b', added: 3, removed: 0 }] });
    }
  }

  await note();
  const cut = wireOutline(await outline(store, id));
  const sections = cut.sections.map(section => {
    const content = store.sections.content(id, section.start)!;
    return {
      start: content.start, seq: content.seq, items: content.items.map(item => item.id), inner: content.inner,
      turns: content.turns.map(turn => turn.id), around: content.around.map(item => item.of ? [item.id, item.of] : [item.id])
    };
  });
  // What the rows do not read is left out, for the size of it.
  const unread = new Set(['conversationId', 'createdAt', 'updatedAt', 'completedAt', 'startedAt', 'origin', 'deleted', 'native', 'input', 'usage']);
  const bare = (item: Record<string, unknown>) => Object.fromEntries(Object.entries(item).filter(([key, value]) => value !== null && value !== undefined && !unread.has(key)));
  check('conversation.sections.sample', stable({
    items: store.conversationItems(id).map(item => bare(wireItem(item) as never)), turns: store.conversationTurns(id).map(turn => bare(turn as never)), outline: cut, sections, grown
  }, '/nowhere', new Map()), { compact: true });
  store.close();
});
