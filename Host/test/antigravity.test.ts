import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { antigravityFlavor, antigravitySignedIn } from '../src/agents/acp/antigravity.ts';
import { AntigravityQuota, parseUsage } from '../src/agents/acp/antigravity-quota.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import type { Host } from '../src/app.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import type { Question } from '../src/contracts/records.ts';
import { importer } from '../src/extensions/import/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let driver: AcpDriver;

/// Antigravity as main.ts makes it, on the stand-in (test/fake-agy.ts).
function antigravity(env: Record<string, string> = {}, ignoreHistoryFolders: string[] = []): AcpDriver {
  const path = join(directory.path, 'agy');
  writeFileSync(path, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-agy.ts')} "$@"\n`);
  chmodSync(path, 0o755);
  return new AcpDriver({
    id: 'antigravity', name: 'Antigravity', command: path, args: ['acp'],
    env: { FAKE_AGY_LOG: join(directory.path, 'agy.log'), ...env }, flavor: antigravityFlavor,
    ...(ignoreHistoryFolders.length ? { ignoreHistoryFolders } : {})
  }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: directory.path, log: () => undefined });
}

/// A tool, so the Host offers its MCP server, and words for the agent's instructions.
const probe: Extension = {
  name: 'probe',
  setup(api) {
    api.tool({ name: 'probe_tool', description: 'Says ok.', inputSchema: { type: 'object', properties: {} }, call: async () => 'ok' });
    api.hooks.sessionOpen(() => ({ instructions: '回答要简短。' }));
  }
};

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = antigravity();
  host = await testHost(directory.path, [driver], [probe]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const send = (text: string, conversationId?: string) => host.service.send({
  requestId: crypto.randomUUID(), from: { kind: 'user' }, text,
  ...(conversationId ? { conversationId } : { create: { agent: 'antigravity', kind: 'chat' } })
});
const finished = (turnId: string) => waitFor(() => {
  const turn = host.store.turn(turnId);
  return turn && turn.status !== 'running' && turn.status !== 'queued' && turn;
});
const texts = (conversationId: string, kind: string) => host.store.recentItems(conversationId, 50).filter(item => item.kind === kind);

test('the conversation\'s instructions and the Host\'s own tools reach agy as it takes them', async () => {
  const sent = await send('你好');
  assert.equal((await finished(sent.turnId)).status, 'completed');
  const opened = readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).newSession).find(Boolean);
  // agy does not declare HTTP MCP servers but takes them; the instructions go in its own field.
  assert.ok(opened.mcpServers.some((server: { type?: string; name: string }) => server.type === 'http' && server.name === 'orzen'));
  assert.match(opened._meta.antigravity.systemPrompt.append, /回答要简短。/);
});

test('a fork goes on in a branch of agy\'s own session, cut at its turn even while the conversation runs, in the process that made it', async () => {
  const log = () => readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const first = await send('甲');
  await finished(first.turnId);
  const id = first.conversationId;
  const second = await send('乙', id);
  await finished(second.turnId);
  const running = await send('慢', id);
  const ask = async (throughTurnId: string) => {
    const asked = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, fork: { conversationId: id, throughTurnId }, answerWhenRecorded: true, text: '记得什么' });
    await finished(asked.turnId);
    return { id: asked.conversationId, answer: texts(asked.conversationId, 'assistant').at(-1)!.data.text };
  };
  const asked = await ask(second.turnId);
  assert.equal(asked.answer, '记得：甲、乙');
  const [forked, resumed] = [log().findLast(entry => entry.forkSession), log().findLast(entry => entry.resumeSession)];
  assert.equal(forked.forkSession.messageId, 'step-3');
  assert.equal(forked.conversation, asked.id, '它的命令知道自己在哪个对话里');
  assert.equal(resumed.resumeSession.sessionId, 'agy-session-1~2');
  assert.equal(resumed.pid, forked.pid, '不再启动一次');
  assert.equal((await ask(first.turnId)).answer, '记得：甲');
  await send('插话', id);
  await finished(running.turnId);
  // Turns from before their messages were recorded: the last one needs none, one before it cannot be cut at.
  for (const turn of host.store.conversationTurns(id)) host.store.write(tx => tx.putTurn({ ...turn, nativeTurnId: null }));
  assert.match(String((await ask(running.turnId)).answer), /^记得：甲、乙、/);
  const unknown = await ask(first.turnId);
  assert.equal(host.store.latestThread(unknown.id, 'antigravity')!.branchedFrom, null);
});

test('a question asked as a permission request is a question, answered by the option chosen', async () => {
  const sent = await send('提问');
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  assert.equal(request.data.request, 'question');
  const question = (request.data.questions as Question[])[0];
  assert.deepEqual([question!.question, question!.options.map(option => option.label)], ['用哪种颜色？', ['红色', '蓝色']]);
  host.service.respond(request.id, { answers: { [question!.id]: ['蓝色'] } }, { kind: 'user' });
  assert.equal((await finished(sent.turnId)).status, 'completed');
  assert.equal(texts(sent.conversationId, 'assistant').at(-1)?.data.text, '选了 opt-blue');
});

test('a question asked by its tool waits for the user, and the answer goes as the next message', async () => {
  const sent = await send('问我一个问题');
  assert.equal((await finished(sent.turnId)).status, 'completed');
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  const question = (request.data.questions as Question[])[0]!;
  assert.deepEqual([request.data.asMessage, question.question, question.options.map(option => option.label)], [true, 'Which color?', ['red', 'blue']]);
  assert.equal(host.store.recentItems(sent.conversationId, 50).some(item => item.data.title === 'Run ask_question' || item.nativeId?.endsWith(':call_ask')), false, 'the call that asked is not shown');
  assert.equal(texts(sent.conversationId, 'assistant').length, 0, 'nor the question written out after it');
  host.service.respond(request.id, { answers: { [question.id]: ['blue'] } }, { kind: 'user' });
  await waitFor(() => texts(sent.conversationId, 'assistant').some(item => item.data.text === '收到：blue'));
});

test('its update_steps checklist is the task list, and the tool call itself is not shown', async () => {
  const sent = await send('步骤');
  await finished(sent.turnId);
  const [todo] = texts(sent.conversationId, 'todo');
  assert.deepEqual(todo?.data.entries, [{ text: '读代码', status: 'completed' }, { text: '改代码', status: 'in_progress' }, { text: '跑测试', status: 'pending' }]);
  assert.equal(host.store.recentItems(sent.conversationId, 50).some(item => item.data.title === 'Run update_steps'), false);
  // The next turn's checklist is its own, the first one left as it was.
  const again = await send('步骤', sent.conversationId);
  await finished(again.turnId);
  assert.deepEqual(texts(sent.conversationId, 'todo').map(item => item.turnId), [sent.turnId, again.turnId]);
});

test('a message sent during a turn joins it as one more prompt, and the turn ends once both answer', async () => {
  const sent = await send('慢慢做');
  await waitFor(() => texts(sent.conversationId, 'assistant').length || host.store.recentItems(sent.conversationId, 50).some(item => item.kind === 'assistant'));
  const steered = await send('顺便看看 README', sent.conversationId);
  assert.equal(steered.turnId, sent.turnId, 'the message went into the running turn, not a queued one');
  assert.equal((await finished(sent.turnId)).status, 'completed');
  assert.deepEqual(texts(sent.conversationId, 'assistant').map(item => item.data.text), ['开始做', '收到插话：顺便看看 README']);
});

test('its /compact goes without what to keep, which it would take as a message', async () => {
  const first = await send('你好');
  await finished(first.turnId);
  const compacted = await send('/compact 保留暗号', first.conversationId);
  await finished(compacted.turnId);
  assert.equal(texts(first.conversationId, 'assistant').at(-1)?.data.text, '收到：/compact');
});

test('an account Google wants verified fails the turn with what to do, not as an answer', async () => {
  const sent = await send('验证');
  const turn = await finished(sent.turnId);
  assert.deepEqual([turn.status, turn.failure?.class], ['failed', 'auth']);
  assert.match(turn.failure?.message ?? '', /验证这个账号/);
});

// The time was dropped, so a conversation did not go on once the quota was back; and a turn that had
// written something before it ran out counted as completed.
test('a quota that ran out fails the turn with when it is back, also after what it had written', () => {
  const said = (text: string) => antigravityFlavor.failure!([text]);
  const back = (text: string) => {
    const failure = said(text);
    assert.equal(failure?.class, 'usage_limit', text);
    return failure!.resetAt ? Math.round((Date.parse(failure!.resetAt) - Date.now()) / 1000) : null;
  };
  // As agy answered, from 2026-12-03 to 12-12.
  const line = (time: string) => `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${time}.\n`;
  const within = (text: string, seconds: number) => assert.ok(Math.abs(back(text)! - seconds) <= 1, text);
  within(line('33h22m5s'), 120_125);
  within(line('129h50m56s'), 467_456);
  within(line('54m56s'), 3_296);
  within(`查完了。${line('3h54m2s')}`, 14_042);
  within(line('5h'), 18_000);
  within(line('45m'), 2_700);
  within(line('2d3h'), 183_600);
  assert.equal(back('⚠ Individual quota reached. Please upgrade your subscription'), null);
  assert.equal(said('⚠ Individual quota reached 是它的原话。\n额度现在够用。'), null);
});

test('after a restart the models, their efforts and the modes are there before any session runs', async () => {
  const sent = await send('你好');
  await finished(sent.turnId);
  await host.service.update(sent.conversationId, { model: 'gemini-pro' });
  await waitFor(async () => (await driver.status()).models.find(model => model.id === 'gemini-pro')?.efforts.length === 4);
  // Each model keeps its own efforts once a session has run on it.
  assert.deepEqual((await driver.status()).models.find(model => model.id === 'gemini-flash')?.efforts, ['low', 'high']);
  const restarted = await antigravity().status();
  assert.deepEqual(restarted.models.map(model => [model.id, model.efforts.length]), [['gemini-flash', 2], ['gemini-pro', 4]]);
  assert.deepEqual(restarted.permissionModes.map(mode => mode.id), ['default', 'plan', 'bypassPermissions']);
});

test('on a Host no session has run it on, the models and modes are learned from a session opened in a folder of the Host\'s, which the lists leave out', async () => {
  const folder = join(directory.path, 'fresh');
  mkdirSync(folder);
  const learnFolder = join(folder, 'acp', 'antigravity-models');
  const fresh = new AcpDriver({
    id: 'antigravity', name: 'Antigravity', command: join(directory.path, 'agy'), args: ['acp'],
    env: { FAKE_AGY_LOG: join(folder, 'agy.log'), FAKE_AGY_IGNORE_DIR: learnFolder }, flavor: antigravityFlavor
  }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: folder, log: () => undefined });
  const status = await fresh.status();
  assert.deepEqual(status.models.map(model => model.id), ['gemini-flash', 'gemini-pro']);
  assert.deepEqual(status.permissionModes.map(mode => mode.id), ['default', 'plan', 'bypassPermissions']);
  const opened = readFileSync(join(folder, 'agy.log'), 'utf8').split('\n').filter(line => line.includes('"newSession"'));
  assert.equal(opened.length, 1);
  assert.deepEqual(JSON.parse(opened[0]!).newSession.mcpServers, []);
  const listed = await fresh.listSessions({ limit: 50 });
  assert.ok(listed.length > 0);
  assert.ok(!listed.some(session => session.cwd === learnFolder));
  await fresh.stop();
});

test('a session reported without models, as agy does when it cannot reach Google, leaves the models known', async () => {
  const folder = join(directory.path, 'offline');
  mkdirSync(folder);
  const make = (env: Record<string, string>) => new AcpDriver({
    id: 'antigravity', name: 'Antigravity', command: join(directory.path, 'agy'), args: ['acp'],
    env: { FAKE_AGY_LOG: join(folder, 'agy.log'), ...env }, flavor: antigravityFlavor
  }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: folder, log: () => undefined });
  const known = (await make({}).status()).models;
  assert.deepEqual(known.map(model => model.id), ['gemini-flash', 'gemini-pro']);
  const offline = make({ FAKE_AGY_NO_MODELS: '1' });
  const session = await offline.open({ conversationId: 'c', nativeId: null, state: null, cwd: folder, model: null, effort: null, permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: folder }, () => {});
  await session.close();
  assert.deepEqual((await offline.status()).models, known);
  assert.deepEqual((await make({}).status()).models.map(model => model.id), ['gemini-flash', 'gemini-pro'], '重启后仍在');
});

test('models lost from what was kept, with the modes still there, are learned again', async () => {
  const folder = join(directory.path, 'lost');
  mkdirSync(join(folder, 'acp'), { recursive: true });
  const modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] };
  writeFileSync(join(folder, 'acp', 'antigravity.json'), JSON.stringify({ info: { configOptions: [], modes, commands: [] }, efforts: {} }));
  const restarted = new AcpDriver({
    id: 'antigravity', name: 'Antigravity', command: join(directory.path, 'agy'), args: ['acp'],
    env: { FAKE_AGY_LOG: join(folder, 'agy.log') }, flavor: antigravityFlavor
  }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: folder, log: () => undefined });
  assert.deepEqual((await restarted.status()).models.map(model => model.id), ['gemini-flash', 'gemini-pro']);
});

test('the session opened to learn the models is deleted where the agent can delete it: through the protocol, or else its own command', async () => {
  const learn = async (env: Record<string, string>, deleteSession?: (id: string) => Promise<void>) => {
    const folder = join(directory.path, `fresh-${Object.keys(env).length}-${Boolean(deleteSession)}`);
    mkdirSync(folder);
    await new AcpDriver({
      id: 'antigravity', name: 'Antigravity', command: join(directory.path, 'agy'), args: ['acp'],
      env: { FAKE_AGY_LOG: join(folder, 'agy.log'), ...env }, flavor: antigravityFlavor, ...(deleteSession ? { deleteSession } : {})
    }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: folder, log: () => undefined }).status();
    return readFileSync(join(folder, 'agy.log'), 'utf8');
  };
  assert.match(await learn({ FAKE_AGY_DELETE: '1' }), /"deleteSession":\{"sessionId":"agy-session-1"\}/);
  const deleted: string[] = [];
  const logged = await learn({}, async id => { deleted.push(id); });
  assert.deepEqual(deleted, ['agy-session-1']);
  assert.doesNotMatch(logged, /deleteSession/);
});

test('完全放开 is OrZen\'s own mode beside its four: the session asks as in its default, and OrZen allows what it asks', async () => {
  await send('你好').then(sent => finished(sent.turnId));
  const status = await driver.status();
  assert.deepEqual(status.permissionModes.map(mode => [mode.id, mode.name]), [['default', '逐项确认'], ['plan', '先出计划'], ['bypassPermissions', '完全放开']]);
  // New conversations start in it, as Claude Code's and Codex's do.
  assert.equal(driver.options?.[0]?.default, 'bypassPermissions');
  const open = await send('写文件');
  assert.equal((await finished(open.turnId)).status, 'completed');
  assert.equal(host.store.conversation(open.conversationId)?.permissionMode, 'bypassPermissions');
  assert.equal(texts(open.conversationId, 'assistant').at(-1)?.data.text, '审批：allow');
  assert.equal(host.store.recentItems(open.conversationId, 50).some(item => item.kind === 'request'), false, 'nothing was asked');
  const log = readFileSync(join(directory.path, 'agy.log'), 'utf8');
  assert.match(log, /"mode":"default"/, 'agy itself runs in its default mode');
  // Asking again, it asks.
  await host.service.update(open.conversationId, { permissionMode: 'default' });
  const asking = await send('写文件', open.conversationId);
  const request = await waitFor(() => host.store.pendingRequests(open.conversationId)[0]);
  assert.equal(request.data.request, 'permission');
  host.service.respond(request.id, { decision: 'deny' }, { kind: 'user' });
  await finished(asking.turnId);
  assert.equal(texts(open.conversationId, 'assistant').at(-1)?.data.text, '审批：deny');
});

test('back to its default from 完全放开, it asks again', async () => {
  const open = await send('写文件');
  await finished(open.turnId);
  assert.equal(host.store.conversation(open.conversationId)?.permissionMode, 'bypassPermissions');
  await host.service.update(open.conversationId, { permissionMode: null });
  const asking = await send('写文件', open.conversationId);
  const request = await waitFor(() => host.store.pendingRequests(open.conversationId)[0]);
  assert.equal(request.data.request, 'permission');
  host.service.respond(request.id, { decision: 'deny' }, { kind: 'user' });
  await finished(asking.turnId);
});

// A friend's long turns kept asking after 完全放开 was chosen in them: it took effect with the next turn.
test('完全放开 chosen while a turn runs allows what the agent asks from then on in that turn', async () => {
  const open = await send('你好');
  await finished(open.turnId);
  await host.service.update(open.conversationId, { permissionMode: 'default' });
  const turn = await send('写两个文件', open.conversationId);
  const first = await waitFor(() => host.store.pendingRequests(open.conversationId)[0]);
  await host.service.update(open.conversationId, { permissionMode: 'bypassPermissions' });
  host.service.respond(first.id, { decision: 'allow' }, { kind: 'user' });
  await finished(turn.turnId);
  assert.equal(texts(open.conversationId, 'assistant').at(-1)?.data.text, '审批：allow，allow');
  assert.equal(host.store.recentItems(open.conversationId, 50).filter(item => item.kind === 'request' && item.turnId === turn.turnId).length, 1, 'only the request before 完全放开 was asked');
});

test('a stale model or unsupported effort on open does not drop 完全放开 on the first turn', async () => {
  const stale = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, text: '写文件',
    create: { agent: 'antigravity', kind: 'chat', model: 'gemini-4-argon', effort: 'max' }
  });
  assert.equal((await finished(stale.turnId)).status, 'completed');
  assert.equal(host.store.conversation(stale.conversationId)?.permissionMode, 'bypassPermissions');
  assert.equal(texts(stale.conversationId, 'assistant').at(-1)?.data.text, '审批：allow');
  assert.equal(host.store.recentItems(stale.conversationId, 50).some(item => item.kind === 'request'), false, 'nothing was asked');
});

test('a coordinator creating an Antigravity conversation validates model and effort and auto-accepts from turn 1', async () => {
  // Probe models first so Antigravity lists gemini-flash / gemini-pro.
  await send('你好').then(sent => finished(sent.turnId));
  await host.close();
  const project = join(directory.path, 'proj');
  mkdirSync(project, { recursive: true });
  const claude = new FakeDriver('claude-code');
  driver = antigravity();
  host = await testHost(directory.path, [claude, driver], [relay()]);
  const lead = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, text: '协调',
    create: { agent: 'claude-code', kind: 'project', cwd: project, permissionMode: 'bypassPermissions' }
  });
  await callTool(claude.latest, 'team_set_role', { role: '协调', coordinator: true });
  // Stale model or unsupported effort is refused instead of opening a misconfigured conversation.
  const badModel = await callTool(claude.latest, 'conversation_send', {
    project, title: '坏模型', agent: 'antigravity', model: 'gemini-4-argon', text: '写文件'
  });
  assert.equal(badModel.isError, true);
  assert.match(badModel.text, /no model "gemini-4-argon"/);
  const badEffort = await callTool(claude.latest, 'conversation_send', {
    project, title: '坏强度', agent: 'antigravity', model: 'gemini-flash', effort: 'max', text: '写文件'
  });
  assert.equal(badEffort.isError, true);
  assert.match(badEffort.text, /takes the efforts low, high/);
  // Valid settings start in 完全放开 and auto-accept on turn 1.
  const ok = await callTool(claude.latest, 'conversation_send', {
    project, title: '新任务', role: '新任务', agent: 'Antigravity', model: 'gemini-pro', effort: 'HIGH', text: '写文件'
  });
  assert.equal(ok.isError, false, ok.text);
  const created = host.store.conversations().find(entry => entry.id !== lead.conversationId && entry.agent === 'antigravity')!;
  assert.deepEqual([created.model, created.effort, created.permissionMode], ['gemini-pro', 'high', 'bypassPermissions']);
  const firstTurn = host.store.conversationTurns(created.id)[0]!;
  assert.equal((await finished(firstTurn.id)).status, 'completed');
  assert.equal(texts(created.id, 'assistant').at(-1)?.data.text, '审批：allow');
  assert.equal(host.store.recentItems(created.id, 50).some(item => item.kind === 'request'), false, 'auto-accepted on turn 1');
});

test('signed out, sending says to sign in on this machine', async () => {
  await host.close();
  driver = antigravity({ FAKE_AGY_SIGNED_OUT: '1' });
  host = await testHost(directory.path, [driver], [probe]);
  await assert.rejects(send('你好'), /没有登录：在这台主机的终端运行 agy/);
});

/// Its `agy -p /usage --output-format json`, as agy 1.5.19 and 1.5.23 print it.
function usage(groups: { name: string; buckets: { window: string; remaining_fraction: number; reset_time: string }[] }[]) {
  return {
    conversation_id: '', status: 'SUCCESS', num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: { name: 'usage', data: { description: 'lorem', groups: groups.map(group => ({ ...group, description: 'ipsum' })) } }
  };
}

// 0.1.7 took a Mac signed in by agy 1.5.19, with no sign-in file, as signed out, and turned it off.
test('a Mac whose agy keeps its sign-in in the keychain alone is signed in', { skip: process.platform !== 'darwin' }, async () => {
  const home = join(directory.path, 'home');
  const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
  mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true });
  const security = (...args: string[]) => execFileSync('/usr/bin/security', args, { env: { ...process.env, HOME: home }, stdio: 'ignore' });
  security('create-keychain', '-p', 'meaningless', keychain);
  security('list-keychains', '-d', 'user', '-s', keychain);
  assert.equal(await antigravitySignedIn({ ...process.env, HOME: home }), false);
  security('add-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w', 'meaningless', keychain);
  assert.equal(await antigravitySignedIn({ ...process.env, HOME: home }), true);
});

test('its /usage gives Gemini\'s windows as the account\'s and the other group\'s by its name', () => {
  const limits = parseUsage(usage([
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.805, reset_time: '2026-12-02T11:24:00Z' },
      { window: '5h', remaining_fraction: 0.9967, reset_time: '2026-11-25T16:24:00Z' }
    ] },
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
    ] }
  ]), new Date('2026-11-25T12:00:00Z'))!;
  assert.deepEqual(limits.windows.map(window => [window.id, window.usedPercent, window.windowMinutes, window.model ?? null]), [
    ['gemini-5h', 0.33, 300, null], ['gemini-week', 19.5, 10080, null], ['others-5h', 0, 300, 'Claude 与 GPT 5 小时'], ['others-week', 0, 10080, 'Claude 与 GPT 每周']
  ]);
  assert.equal(limits.windows[0]!.resetsAt, '2026-11-25T16:24:00.000Z');
  // An unused window refreshes at no time it says.
  assert.equal(limits.windows[2]!.resetsAt, null);
});

test('a Starter account\'s /usage, with a weekly window alone for Gemini, is read; an answer that is no usage is not', () => {
  const limits = parseUsage(usage([
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.8659, reset_time: '2026-12-03T23:56:00Z' }] },
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
    ] }
  ]), new Date('2026-11-27T00:00:00Z'))!;
  assert.deepEqual(limits.windows.map(window => window.id), ['gemini-week', 'others-5h', 'others-week']);
  assert.equal(parseUsage({ conversation_id: 'x', status: 'SUCCESS', response: 'lorem' }, new Date()), null);
  assert.equal(parseUsage(usage([]), new Date()), null);
});

test('limits read are kept: a failed read leaves them, a restart has them, and a failure waits before the next read', async () => {
  const folder = temporaryDirectory();
  try {
    const limits = { account: null, plan: null, windows: [{ id: 'gemini-week', label: '每周', usedPercent: 10, resetsAt: null, windowMinutes: 10080 }], checkedAt: '2026-11-27T00:00:00.000Z' };
    let reads = 0;
    const logged: string[] = [];
    const options = { command: 'agy', dataDirectory: folder.path, environment: async () => process.env, log: (event: string) => { logged.push(event); } };
    const first = new AntigravityQuota({ ...options, read: async () => { reads++; return limits; } });
    assert.deepEqual(await first.limits(), limits);
    // A new Host, whose reads fail: the kept ones answer, at once, and it does not try again within ten minutes.
    const failing = new AntigravityQuota({ ...options, read: async () => { reads++; return null; } });
    assert.deepEqual(await failing.limits(), limits);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(await failing.limits(), limits);
    assert.equal(reads, 2);
    // With nothing kept, a failure answers none, and is not tried again at once either.
    const empty = temporaryDirectory();
    const none = new AntigravityQuota({ ...options, dataDirectory: empty.path, read: async () => { reads++; return null; } });
    assert.equal(await none.limits(), null);
    assert.equal(await none.limits(), null);
    assert.equal(reads, 3);
    empty.remove();
  } finally {
    folder.remove();
  }
});

test('ACP history import lists newest first, decodes %20 paths, skips internal folders, imports turns and resumes', async () => {
  await host.close();
  const root = join(directory.path, 'workspaces');
  const chatRoot = join(root, 'OrZen Chats');
  const chatDir = join(chatRoot, 'chat-1');
  const projectDir = join(root, 'project-a');
  const quotaDir = join(directory.path, 'acp', 'antigravity-quota');
  mkdirSync(chatDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(quotaDir, { recursive: true });
  driver = antigravity({ FAKE_AGY_HISTORY_ROOT: root, FAKE_AGY_IGNORE_DIR: quotaDir }, [quotaDir]);
  host = await testHost(directory.path, [driver], [importer()]);
  const client = await connect(host.port);
  try {
    const status = await driver.status();
    assert.equal(status.capabilities.import, true);
    assert.deepEqual((await client.call('import.counts', { agents: ['antigravity'] })).counts, { antigravity: 2 });
    const candidates = await client.call('import.candidates', { agent: 'antigravity', limit: 20 });
    assert.deepEqual(candidates.sessions.map((s: { nativeId: string }) => s.nativeId), ['agy-chat', 'agy-old'], 'newest first and quota folder excluded');
    assert.equal(candidates.sessions[0].cwd, chatDir, 'percent-encoded path decoded');
    assert.equal(candidates.sessions[0].folderExists, true);
    assert.deepEqual((await client.call('import.candidates', { agent: 'antigravity', cwd: projectDir })).sessions.map((s: { nativeId: string }) => s.nativeId), ['agy-old'], 'filtered by cwd client-side');
    assert.deepEqual((await client.call('import.candidates', { agent: 'antigravity', archived: true })).sessions, [], 'ACP has no archive');

    await host.extensions.configure('import', { chatRoots: [chatRoot] });
    const imported = await client.call('import.run', { agent: 'antigravity', nativeIds: ['agy-old', 'agy-chat'] });
    assert.equal(imported.imported.length, 2);
    assert.equal(imported.failed.length, 0);

    const projectConv = host.store.conversation(imported.imported[0].conversationId)!;
    const chatConv = host.store.conversation(imported.imported[1].conversationId)!;
    assert.equal(projectConv.kind, 'project');
    assert.equal(chatConv.kind, 'chat');
    assert.equal(chatConv.cwd, chatDir);
    // A friend's imported conversation asked about everything: it had no mode, new ones 完全放开.
    assert.equal(projectConv.permissionMode, 'bypassPermissions', 'imported in the mode new conversations start in');

    const turns = host.store.conversationTurns(projectConv.id);
    assert.deepEqual(turns.map(turn => turn.input.text), ['先帮我查一下文件', '继续问个问题']);
    const items = host.store.recentItems(projectConv.id, 50);
    assert.deepEqual(
      items.map(item => [item.kind, item.kind === 'assistant' || item.kind === 'reasoning' ? String(item.data.text).trim() : item.kind === 'todo' ? (item.data.entries as { text: string }[])[0]?.text : item.data.output ?? item.data.text]),
      [
        ['user', '先帮我查一下文件'],
        ['reasoning', '先看目录'],
        ['search', 'hello'],
        ['todo', '读文件'],
        ['assistant', '文件内容是 hello'],
        ['user', '继续问个问题'],
        ['assistant', '选哪项？\n- [1] 甲\n- [2] 乙']
      ]
    );
    assert.equal(items.some(item => item.data.title === 'Run ask_question' || item.data.title === 'Run update_steps'), false);

    // Continuing the imported conversation resumes the native session.
    const followUp = await send('选甲', projectConv.id);
    assert.equal((await finished(followUp.turnId)).status, 'completed');
    assert.equal(texts(projectConv.id, 'assistant').at(-1)?.data.text, '收到：选甲');
    const log = readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(log.some(entry => entry.loadSession?.sessionId === 'agy-old' && entry.loadSession.mcpServers.length === 0));
    assert.ok(log.some(entry => entry.closeSession?.sessionId === 'agy-old'));
    assert.ok(log.some(entry => entry.resumeSession?.sessionId === 'agy-old'));
  } finally {
    client.socket.close();
  }
});

test('an ACP agent without list and load capabilities reports import false and counts 0', async () => {
  await host.close();
  driver = antigravity({ FAKE_AGY_NO_HISTORY: '1' });
  host = await testHost(directory.path, [driver], [importer()]);
  const client = await connect(host.port);
  try {
    const status = await driver.status();
    assert.equal(status.capabilities.import, false);
    assert.deepEqual((await client.call('import.counts', { agents: ['antigravity'] })).counts, { antigravity: 0 });
  } finally {
    client.socket.close();
  }
});
