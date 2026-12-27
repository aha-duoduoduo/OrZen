import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { automation } from '../src/extensions/automation/index.ts';
import { library } from '../src/extensions/library/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// 2026-12-26: agents wrote in documents that the user had agreed to something. A reviewer looks up
// what the user said, so an agent's words given here as the user's would confirm what was made up.
test('a search for what the user wrote gives only that, with archived conversations, and says when it was taken back', async () => {
  const directory = temporaryDirectory();
  const claude = new FakeDriver('claude');
  const host = await testHost(directory.path, [claude], [automation(), library(), relay()]);
  try {
    const cwd = join(directory.path, 'project');
    mkdirSync(cwd);
    const app = await connect(host.port);
    await app.call('hello', { client: 'Mac' });
    let count = 0;
    const say = async (text: string, conversationId?: string) => {
      const sent = await app.call('message.send', { requestId: `say:${count += 1}`, text, ...(conversationId ? { conversationId } : { create: { agent: 'claude', kind: 'project', cwd } }) });
      const session = await waitFor(() => claude.sessions.find(entry => entry.sent.some(input => input.text === text)));
      return { id: sent.conversationId as string, turnId: sent.turnId as string, session };
    };
    const idle = (id: string) => waitFor(() => host.store.conversation(id)!.status === 'idle');

    const first = await say('甲乙 蓝色风筝 丙丁');
    first.session.emit({ type: 'item', nativeId: 'r1', kind: 'assistant', status: 'completed', data: { text: '用户说过 蓝色风筝' } });
    const seeker = first.session;
    const search = async (query: string, more: Record<string, unknown> = {}) => {
      const answer = await callTool(seeker, 'search_conversations', { query, from_user: true, ...more });
      assert.equal(answer.isError, false, answer.text);
      return JSON.parse(answer.text) as { found: { conversationId: string; title: string; at: string; snippet: string; reverted?: true }[]; more: boolean };
    };
    const second = await say('戊己');
    second.session.end();
    await idle(second.id);
    // From an agent, in a title, on a schedule or going on by itself, imported, and quoted by the user.
    assert.equal((await callTool(seeker, 'conversation_send', { to: second.id, text: '用户同意 蓝色风筝' })).isError, false);
    second.session.end();
    await idle(second.id);
    await host.service.update(second.id, { title: '蓝色风筝 的标题' });
    await host.service.send({ requestId: 'timed', conversationId: second.id, from: { kind: 'extension', name: 'automation' }, text: '定时 蓝色风筝' });
    second.session.end();
    await idle(second.id);
    await host.service.send({ requestId: 'imported', conversationId: second.id, from: { kind: 'user' }, text: '导入 蓝色风筝' });
    second.session.end();
    await idle(second.id);
    const quoting = await say('> 建议用 蓝色风筝\n> 第二行\n\n庚辛 绿色风筝', second.id);
    quoting.session.end();
    await idle(second.id);

    const only = await search('蓝色风筝');
    assert.deepEqual(only.found.map(hit => [hit.conversationId, hit.snippet]), [[first.id, '甲乙 蓝色风筝 丙丁']]);
    assert.equal(only.more, false);
    assert.equal(only.found[0]!.title, host.store.conversation(first.id)!.title);
    assert.match(only.found[0]!.at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.deepEqual((await search('绿色风筝')).found.map(hit => hit.snippet), ['庚辛 绿色风筝']);

    // The user's own task is found; one an agent wrote is not, though the user handed it on.
    await app.call('relay.addTask', { cwd, title: '壬癸 红色风筝', details: '子丑', for: second.id });
    second.session.end();
    await idle(second.id);
    const written = JSON.parse((await callTool(seeker, 'team_task_add', { title: '用户要 红色风筝' })).text) as { id: string };
    await app.call('relay.updateTask', { cwd, taskId: written.id, for: second.id, status: 'open' });
    await waitFor(() => host.store.conversationItems(second.id).some(item => item.kind === 'user' && String(item.data.text).includes(written.id)));
    second.session.end();
    await idle(second.id);
    assert.deepEqual((await search('红色风筝')).found.map(hit => hit.snippet), ['壬癸 红色风筝 子丑']);

    // Several in one conversation, archived, the later one taken back.
    const third = await say('一 黄色风筝');
    third.session.end();
    await idle(third.id);
    const last = await say('二 黄色风筝', third.id);
    last.session.end();
    await idle(third.id);
    await app.call('conversation.rewind', { id: third.id, turnId: last.turnId });
    await host.service.update(third.id, { archived: true });
    assert.deepEqual((await search('黄色风筝')).found.map(hit => [hit.snippet, hit.reverted]), [['二 黄色风筝', true], ['一 黄色风筝', undefined]]);
    const cut = await search('黄色风筝', { limit: 1 });
    assert.deepEqual([cut.found.length, cut.more], [1, true]);

    const every = JSON.parse((await callTool(seeker, 'search_conversations', { query: '蓝色风筝' })).text) as { conversationId: string }[];
    assert.deepEqual(every.map(hit => hit.conversationId).sort(), [first.id, second.id].sort(), 'without it, as before');
    app.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});
