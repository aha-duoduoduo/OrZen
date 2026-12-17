import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { antigravityFlavor, antigravityProgram, antigravitySignedIn } from '../src/agents/acp/antigravity.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import type { Host } from '../src/app.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import type { Question } from '../src/contracts/records.ts';
import { importer } from '../src/extensions/import/index.ts';
import { connect, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let driver: AcpDriver;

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
  // Real third-party model limit message (Claude on Antigravity, 2026-12-16).
  const thirdParty = '⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h31m55s.';
  within(thirdParty, 4 * 3600 + 31 * 60 + 55);
  within(`写了一半。\n${thirdParty}\n`, 4 * 3600 + 31 * 60 + 55);
  assert.equal(back('⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset.'), null);
  assert.equal(said(`${thirdParty}\n已经切回 Gemini 了。`), null);
});

test('checking Antigravity\'s version disables auto-update', async () => {
  const agy = join(directory.path, 'agy-ver');
  writeFileSync(agy, '#!/bin/sh\n[ "$*" = "--version" ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] && echo "1.5.29" || exit 9\n', { mode: 0o755 });
  const program = antigravityProgram(agy, async () => process.env);
  assert.equal(await program.version(), '1.5.29');
});

test('完全放开 is OrZen\'s own mode beside its four: the session asks as in its default, and OrZen allows what it asks', async () => {
  await send('你好').then(sent => finished(sent.turnId));
  const status = await driver.status();
  assert.deepEqual(status.permissionModes.map(mode => [mode.id, mode.name]), [['default', '逐项确认'], ['plan', '先出计划'], ['bypassPermissions', '完全放开']]);
  assert.equal(driver.options?.[0]?.default, 'bypassPermissions');
  const open = await send('写文件');
  assert.equal((await finished(open.turnId)).status, 'completed');
  assert.equal(host.store.conversation(open.conversationId)?.permissionMode, 'bypassPermissions');
  assert.equal(texts(open.conversationId, 'assistant').at(-1)?.data.text, '审批：allow');
  assert.equal(host.store.recentItems(open.conversationId, 50).some(item => item.kind === 'request'), false, 'nothing was asked');
  const log = readFileSync(join(directory.path, 'agy.log'), 'utf8');
  assert.match(log, /"mode":"default"/, 'agy itself runs in its default mode');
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

// 0.1.7 took a Mac signed in by agy 1.5.19, with no sign-in file, as signed out; 0.1.15 one signed in
// by 1.5.32, with neither the file nor the keychain item (GitHub issue #4). agy says it itself
// since 1.5.28; older versions have no such command and are looked for in the file and keychain.
test('whether agy is signed in is what `agy login --status` says from 1.5.28 on, never updating itself to say it', async () => {
  const agy = join(directory.path, 'agy');
  const exit = join(directory.path, 'exit');
  const ran = join(directory.path, 'ran');
  writeFileSync(agy, `#!/bin/sh\necho ran >> "${ran}"\n[ "$*" = "login --status" ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 9\nexit $(cat "${exit}")\n`, { mode: 0o755 });
  const signedIn = async (code: number, version?: string | null) => { writeFileSync(exit, String(code)); return antigravitySignedIn(agy, process.env, version); };
  const home = join(directory.path, 'home');
  mkdirSync(join(home, '.gemini'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), 'meaningless');
  writeFileSync(exit, '1');
  assert.equal(await antigravitySignedIn(agy, { ...process.env, HOME: home }, '1.5.27'), true, '1.5.28 以前看旧的登录文件');
  assert.throws(() => readFileSync(ran, 'utf8'), /ENOENT/, '旧版本没有执行命令');
  assert.deepEqual([await signedIn(0, '1.5.28'), await signedIn(1, '1.5.29'), await signedIn(2)], [true, false, null]);
});

// 0.1.7 took a Mac signed in by agy 1.5.19, with no sign-in file, as signed out, and turned it off.
test('a Mac whose agy before 1.5.28 keeps its sign-in in the keychain alone is signed in', { skip: process.platform !== 'darwin' }, async () => {
  const home = join(directory.path, 'keychain-home');
  const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
  mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true });
  const security = (...args: string[]) => execFileSync('/usr/bin/security', args, { env: { ...process.env, HOME: home }, stdio: 'ignore' });
  security('create-keychain', '-p', 'meaningless', keychain);
  security('list-keychains', '-d', 'user', '-s', keychain);
  const agy = join(directory.path, 'agy-unused');
  assert.equal(await antigravitySignedIn(agy, { ...process.env, HOME: home }, '1.5.27'), false);
  security('add-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w', 'meaningless', keychain);
  assert.equal(await antigravitySignedIn(agy, { ...process.env, HOME: home }, '1.5.27'), true);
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
