import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NativeHistory } from '../src/contracts/agents.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

test('organizes imported conversations from a confirmed, revision-specific report', async () => {
  const directory = temporaryDirectory();
  const project = join(directory.path, 'garden-folder');
  const scratch = join(directory.path, 'scripts');
  const chat = join(directory.path, 'loose');
  await Promise.all([project, scratch, chat].map(path => mkdir(path)));

  class Imports extends FakeDriver {
    async readSession(nativeId: string): Promise<NativeHistory> {
      const scripted = nativeId.startsWith('script');
      const authored = nativeId === 'named';
      const text = scripted ? '定时样本检查 2026-12-03T00:00:00Z' : nativeId === 'loose' ? '继续' : '测试园艺样本';
      return {
        nativeId, title: authored ? '用户取的测试标题' : text, cwd: scripted ? scratch : nativeId === 'loose' ? chat : project,
        source: { kind: scripted ? 'exec' : 'cli' }, named: authored,
        createdAt: null, updatedAt: null, model: null,
        turns: [{ text, status: 'completed', model: null, nativeTurnId: null, startedAt: null, completedAt: null, items: [
          { nativeId: 'reply', kind: 'assistant', status: 'completed', data: { text: '修订园艺样本的测试回答' } },
          { nativeId: 'write', kind: 'file_change', status: 'completed', data: { changes: [{ path: join(project, 'soil', 'fixture.txt'), diff: '文件内容不应外露' }] } },
          { nativeId: 'read', kind: 'search', status: 'completed', data: { path: join(project, 'seeds', 'fixture.txt'), output: '读取内容不应外露' } }
        ] }]
      };
    }
  }

  const imported = new Imports('codex');
  imported.renamesOnMove = true;
  const driver = new FakeDriver();
  const host = await testHost(directory.path, [driver, imported], [preferences()]);
  const client = await connect(host.port);
  try {
    const load = (id: string) => host.service.importSession('codex', id, [chat], undefined, false, [chat]);
    const [loose, named, scriptA, scriptB] = await Promise.all(['loose', 'named', 'script-a', 'script-b'].map(load));
    const send = (text: string, conversationId?: string, cwd?: string) => host.service.send({
      requestId: randomUUID(), from: { kind: 'user' }, text,
      ...(conversationId ? { conversationId } : { create: cwd ? { kind: 'project', cwd, agent: driver.id } : { kind: 'chat', agent: driver.id } })
    });

    const busy = await send('运行中的测试', undefined, project);
    const otherFolder = await load('another');
    const reportTurn = await send('整理测试对话');
    const session = driver.latest;
    const call = (tool: string, args?: Record<string, unknown>) => callTool(session, tool, args);
    const ref = (id: string) => 'c' + id.slice(-8);

    const projects = await call('list_conversations', { view: 'projects' });
    assert.match(projects.text, /scripts[^\n]*\t2\tprogram-temp/);
    const repeats = await call('list_conversations', { view: 'repeated' });
    assert.match(repeats.text, /matching lines: 1/);
    assert.ok(repeats.text.includes(ref(scriptA!.id)) && repeats.text.includes(ref(scriptB!.id)));
    assert.match(repeats.text, /program:exec/);
    const group = /2\/(g[0-9a-f]+)/.exec(repeats.text)![1]!;
    const page = await call('list_conversations', { limit: 1 });
    assert.match(page.text, /next: 1/);
    const next = await call('list_conversations', { limit: 1, cursor: 1 });
    assert.match(next.text, /next: 2/);
    assert.notEqual(page.text, next.text);
    const full = await call('list_conversations');
    assert.match(full.text, /用户取的测试标题\tnative-name/);
    const briefs = await call('conversation_organization_briefs', { ids: [ref(loose!.id)] });
    assert.match(briefs.text, /继续\t修订园艺样本的测试回答\t继续/);
    assert.ok(briefs.text.includes(join(project, 'soil')) && briefs.text.includes(join(project, 'seeds')));
    assert.doesNotMatch(briefs.text, /内容不应外露|fixture\.txt/);

    const proposal = {
      projects: [{ path: project, name: '园艺' }],
      titles: [{ id: ref(loose!.id), name: '修订园艺样本' }, { id: ref(named!.id), name: '不能替换这个名字' }],
      moves: [{ id: ref(loose!.id), projectPath: project }, { id: ref(busy.conversationId), projectPath: scratch }],
      archives: [{ reason: '重复的定时检查', group, exceptIds: [] as string[] }]
    };
    const draft = await call('conversation_organization', { action: 'propose', ...proposal });
    assert.equal(draft.isError, false, draft.text);
    assert.match(draft.text, /保留用户起过的名字/);
    assert.match(draft.text, /建议归档（2）/);
    const reportId = /整理报告 ([0-9a-f-]+)/.exec(draft.text)![1];
    assert.equal((await call('conversation_organization', { action: 'execute', reportId })).isError, true);
    assert.equal(host.store.conversation(loose!.id)?.title, '继续');
    assert.equal(host.store.conversation(loose!.id)?.cwd, chat);
    assert.equal(host.store.conversation(scriptA!.id)?.archivedAt, null);
    assert.deepEqual(await client.call('preferences.get'), {});

    session.end();
    await waitFor(() => host.store.turn(reportTurn.turnId)?.status === 'completed');
    const amend = await send('第二个定时检查不要归档', reportTurn.conversationId);
    proposal.archives[0]!.exceptIds.push(ref(scriptB!.id));
    const amended = await call('conversation_organization', { action: 'propose', ...proposal });
    const revisedId = /整理报告 ([0-9a-f-]+)/.exec(amended.text)![1];
    assert.notEqual(revisedId, reportId);
    session.end();
    await waitFor(() => host.store.turn(amend.turnId)?.status === 'completed');
    await send('同意这份新的报告', reportTurn.conversationId);
    assert.equal((await call('conversation_organization', { action: 'execute', reportId })).isError, true);
    const result = await call('conversation_organization', { action: 'execute', reportId: revisedId });
    assert.equal(result.isError, false, result.text);
    const parsed = JSON.parse(result.text);
    assert.equal(parsed.succeeded, 4);
    assert.equal(parsed.skipped[0].ref, ref(busy.conversationId));
    assert.match(parsed.skipped[0].reason, /正在运行/);
    assert.deepEqual(parsed.failed, []);
    // A repeated invocation returns the saved result without performing the operations again.
    assert.equal((await call('conversation_organization', { action: 'execute', reportId: revisedId })).text, result.text);
    assert.deepEqual(await client.call('preferences.get'), { projectNames: { [project]: '园艺' } });
    assert.equal(host.store.conversation(loose!.id)?.title, '修订园艺样本');
    assert.equal(host.store.conversation(loose!.id)?.titleSource, 'user');
    assert.equal(host.store.conversation(loose!.id)?.cwd, project);
    assert.equal(host.service.setGeneratedTitle(loose!.id, '不能盖掉'), false);
    assert.equal(host.store.conversation(named!.id)?.title, '用户取的测试标题');
    assert.equal(host.store.conversation(otherFolder.id)?.cwd, project);
    assert.equal(imported.moves.length, 1);
    assert.ok(host.store.conversation(scriptA!.id)?.archivedAt);
    assert.equal(host.store.conversation(scriptB!.id)?.archivedAt, null);
  } finally {
    client.socket.close();
    await host.close();
    directory.remove();
  }
});
