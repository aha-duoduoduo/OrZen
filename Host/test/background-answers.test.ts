import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHost } from '../src/app.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { callTool, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, waitFor, type FakeSession } from './helpers.ts';

const user = { kind: 'user' as const };

/// Seen with the real Claude Code on 2026-12-12: the user asked something small while the work was still
/// in the background, and who had asked for the work never heard what it came to.
test('a question of the user\'s in between does not cost those who wait for work in the background its answer', { timeout: 60_000 }, async t => {
  const directory = temporaryDirectory();
  const machine = async (name: string) => {
    const agent = new FakeDriver();
    const host = await startHost({ config: await machineConfig(join(directory.path, name), name), agents: [agent], extensions: [delegate(), relay()], log: () => undefined, version: packageVersion() });
    const start = async (folder: string, text: string) => {
      const cwd = join(directory.path, folder);
      mkdirSync(cwd, { recursive: true });
      const { conversationId } = await host.service.send({ requestId: crypto.randomUUID(), from: user, create: { agent: 'fake', kind: 'project', cwd }, text });
      return { id: conversationId, session: agent.latest };
    };
    return { agent, host, start };
  };
  const a = await machine('A');
  const b = await machine('B');
  t.after(async () => {
    await a.host.close();
    await b.host.close();
    directory.remove();
  });
  enrollMachines([a.host, b.host]);
  await waitFor(() => a.host.machines.find('B')?.online, 10_000);

  const say = (session: FakeSession, id: string, text: string) => {
    session.emit({ type: 'item', nativeId: id, kind: 'assistant', status: 'completed', data: { text } });
    session.end();
  };
  const heard = (host: typeof a.host, id: string) => host.store.conversationItems(id).filter(item => item.kind === 'user').map(item => String(item.data.text)).slice(1);

  // The member two conversations wait for, and a task its parent waits for.
  const member = await b.start('member', '成员');
  member.session.end();
  const here = await b.start('here', '本机的协调');
  await callTool(here.session, 'conversation_send', { to: member.id, text: '第一件事' });
  here.session.end();
  const away = await a.start('away', '别处的协调');
  await callTool(away.session, 'conversation_send', { to: member.id, machine: 'B', text: '第二件事' });
  away.session.end();
  const parent = await b.start('parent', '派任务的');
  await callTool(parent.session, 'delegate_task', { prompt: '第三件事', title: '任务', wait: false });
  parent.session.end();
  const child = { id: b.host.store.children(parent.id)[0]!.id, session: b.agent.sessions.find(session => session.sent.some(input => input.text === '第三件事'))! };
  const waiting = [[b.host, here.id], [a.host, away.id], [b.host, parent.id]] as const;
  const all = () => waiting.map(([host, id]) => heard(host, id));
  const idle = (id: string) => waitFor(() => b.host.store.conversation(id)?.status === 'idle');

  // `during`: the work ends while the question is answered, not after.
  for (const during of [false, true]) {
    for (const { id, session } of [member, child]) {
      if (during && id === member.id) {
        await callTool(here.session, 'conversation_send', { to: member.id, text: '再来一次' });
        await callTool(away.session, 'conversation_send', { to: member.id, machine: 'B', text: '再来一次' });
      }
      if (during && id === child.id) await callTool(parent.session, 'delegate_send', { conversationId: child.id, text: '再来一次', wait: false });
      session.backgroundWork = true;
      say(session, `${during}-started`, '在后台跑');
      await idle(id);
      await b.host.service.send({ requestId: `${id}-${during}`, from: user, conversationId: id, text: '二加二' });
      if (during) session.backgroundWork = false;
      say(session, `${during}-aside`, '四');
      await idle(id);
      if (during) {
        // It heard of it within that answer, and begins no turn of its own.
        session.emit({ type: 'ended', error: null });
        continue;
      }
      session.backgroundWork = false;
      session.emit({ type: 'turnStarted' });
      say(session, 'done', '做完了');
    }
    if (during) for (const { session } of [here, away, parent]) session.end();
    const last = during ? /后台的工作已经结束|left running in the background has ended/ : /做完了/;
    await waitFor(() => all().every(texts => texts.some(text => last.test(text))), 10_000).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const texts of all()) {
      assert.equal(texts.filter(text => last.test(text)).length, 1, texts.join(' | '));
      assert.ok(!texts.includes('四'));
    }
    if (during) break;
    // Their own turns, begun by those answers, are over.
    for (const { session } of [here, away, parent]) session.end();
    for (const { session } of [here, away, parent]) session.end();
    await b.host.service.send({ requestId: 'again-here', from: user, conversationId: here.id, text: '继续' });
    await b.host.service.send({ requestId: 'again-parent', from: user, conversationId: parent.id, text: '继续' });
    await a.host.service.send({ requestId: 'again-away', from: user, conversationId: away.id, text: '继续' });
  }
});
