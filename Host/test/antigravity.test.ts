import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { antigravityFlavor, antigravityProgram, antigravitySignedIn } from '../src/agents/acp/antigravity.ts';
import { AntigravityQuota } from '../src/agents/acp/antigravity-quota.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { fitted, type AcpAgentConfig } from '../src/agents/acp/session.ts';
import type { AgentEvent } from '../src/contracts/agents.ts';
import type { Host } from '../src/app.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import type { Question } from '../src/contracts/records.ts';
import { importer } from '../src/extensions/import/index.ts';
import { connect, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let driver: AcpDriver;

function config(env: Record<string, string> = {}, ignoreHistoryFolders: string[] = []): AcpAgentConfig {
  const path = join(directory.path, 'agy');
  writeFileSync(path, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-agy.ts')} "$@"\n`);
  chmodSync(path, 0o755);
  return {
    id: 'antigravity', name: 'Antigravity', command: path, args: ['acp'],
    env: { FAKE_AGY_LOG: join(directory.path, 'agy.log'), ...env }, flavor: antigravityFlavor,
    ...(ignoreHistoryFolders.length ? { ignoreHistoryFolders } : {})
  };
}

const driverOptions = () => ({ environment: async () => process.env, hostVersion: 'test', dataDirectory: directory.path, log: () => undefined });

function antigravity(env: Record<string, string> = {}, ignoreHistoryFolders: string[] = []): AcpDriver {
  return new AcpDriver(config(env, ignoreHistoryFolders), driverOptions());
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

test('lent to another machine, it runs as an agent of none of its own tools with the user-wide rules, reads there unasked, changes files there where its mode allows, and asks for commands', async () => {
  const home = join(directory.path, 'home');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'config', 'AGENTS.md'), 'RULE-OF-THE-USER\n');
  const lent = new AcpDriver({ ...config(), rulesFile: async () => join(home, '.gemini', 'config', 'AGENTS.md') }, driverOptions());
  assert.equal(lent.lends, true);
  const folder = join(directory.path, 'lent');
  mkdirSync(folder);
  for (const [mode, expected] of [['default', 'Read=allow，Write=deny，Bash=deny'], ['accept-edits', 'Read=allow，Write=allow，Bash=deny']] as const) {
    const events: AgentEvent[] = [];
    const asked: string[] = [];
    const session = await lent.open({
      conversationId: `c-${mode}`, nativeId: null, state: null, cwd: folder, model: null, effort: null, permissionMode: mode,
      instructions: 'ORZEN-SAYS', mcpServers: [], attachmentDirectory: folder, remote: { cwd: '/b/p' }
    }, event => {
      events.push(event);
      if (event.type === 'request' && event.data.request === 'permission') {
        asked.push(`${String(event.data.tool)} ${String(event.data.action)} ${JSON.stringify(event.data.input)}`);
        event.respond({ decision: 'deny' });
      }
    });
    await session.send({ messageId: 'm', text: '借用方的工具', attachments: [], context: [] });
    await waitFor(() => events.some(event => event.type === 'turnEnded') || undefined);
    const said = events.flatMap(event => event.type === 'item' && event.kind === 'assistant' ? [String(event.data.text)] : []).join('');
    assert.equal(said, `审批：${expected}`, mode);
    assert.equal(asked.at(-1), 'mcp__machine__Bash command {"command":"ls"}', '问的是借用方的命令');
    await session.close();
  }
  assert.match(readFileSync(join(folder, '.agents', 'agents', 'orzen-remote.md'), 'utf8'), /excludeDefaultComponents: true/);
  const opened = readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(line => line.includes('"newSession"') && line.includes('ORZEN-SAYS')).map(line => JSON.parse(line));
  assert.deepEqual(opened[0].args.slice(-2), ['--agent', 'orzen-remote']);
  assert.match(JSON.stringify(opened[0].newSession._meta), /ORZEN-SAYS\\n\\nRULE-OF-THE-USER/);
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

test('lent to another machine, a file sent with a message is named by its path there, to be read with that machine\'s tools', async () => {
  const lent = new AcpDriver(config(), driverOptions());
  const folder = join(directory.path, 'lent');
  mkdirSync(folder);
  const events: AgentEvent[] = [];
  const session = await lent.open({
    conversationId: 'c-file', nativeId: null, state: null, cwd: folder, model: null, effort: null, permissionMode: 'default',
    instructions: null, mcpServers: [], attachmentDirectory: folder, remote: { cwd: '/b/p' }
  }, event => events.push(event));
  await session.send({ messageId: 'm', text: '看看这个', attachments: [{ id: 'a1', name: 'notes.pdf', mimeType: 'application/pdf', path: '/b/attachments/a1.pdf' }], context: [] });
  await waitFor(() => events.some(event => event.type === 'turnEnded') || undefined);
  const turns = JSON.parse(readFileSync(`${join(directory.path, 'agy.log')}.sessions`, 'utf8')) as Record<string, { text: string }[]>;
  assert.match(turns[session.nativeId]![0]!.text, /\[Attached file: notes\.pdf at \/b\/attachments\/a1\.pdf\]/);
  await session.close();
});

test('history written into a session of a new id is taken only once that session starts; otherwise the old one goes on, to be handed the history as text', async () => {
  const folder = join(directory.path, 'project');
  mkdirSync(folder);
  const open = (unknown: string, writeHistory: AcpAgentConfig['writeHistory']) => {
    const events: AgentEvent[] = [];
    const agent = new AcpDriver({ ...config({ FAKE_AGY_UNKNOWN: unknown }), writeHistory }, driverOptions());
    return agent.open({
      conversationId: 'c-history', nativeId: 'agy-chat', state: null, cwd: folder, model: null, effort: null, permissionMode: 'default',
      instructions: null, mcpServers: [], attachmentDirectory: folder, history: [{ type: 'user', text: 'lorem' }]
    }, event => events.push(event)).then(session => ({ session, written: events.some(event => event.type === 'historyWritten') }));
  };
  for (const [unknown, write, nativeId, written] of [
    ['agy-imported', async () => 'agy-imported', 'agy-chat', false],
    ['none', async () => 'agy-imported', 'agy-imported', true],
    ['none', async () => { throw new Error('导入失败'); }, 'agy-chat', false]
  ] as const) {
    const { session, written: was } = await open(unknown, write);
    assert.deepEqual([session.nativeId, was], [nativeId, written]);
    await session.close();
  }
});

// 2026-12-21: Antigravity 1.6.1 cuts a prompt past 200,000 bytes from its end, the message first,
// and answers nothing; what other extensions and attachments add counts too.
test('what goes before the message is shortened until the prompt fits the bytes the agent takes, never the message', () => {
  const context = [`交接 ${'字'.repeat(70_000)}`, 'a short note'];
  const kept = fitted(context, Buffer.byteLength('你来'.repeat(300)), 200_000);
  assert.ok(kept.reduce((sum, part) => sum + Buffer.byteLength(part), Buffer.byteLength('你来'.repeat(300))) <= 200_000);
  assert.match(kept[0]!, /^交接 字+\n…\[\d+ characters left out\]…\n字+$/);
  assert.equal(kept[1], 'a short note');
  assert.deepEqual(fitted(context, 10, undefined), context);
  assert.ok(fitted([`${'字'.repeat(10_000)}`], 0, 15_000)[0]!.length > 4_000, '按字节截，不多删');
  assert.throws(() => fitted([], 200_001, 200_000), /超过/);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(fitted(['😀'.repeat(5_000)], 0, 10_001)[0]!), '不切开一个字');
});

// 2026-12-25: Several machines signed into the same Antigravity account showed one usage ring per
// machine because quota readings carried account: null. The Host must derive an irreversible id
// from `agy login --status` without keeping or exposing the email.
test('Antigravity quota derives a stable irreversible account id from `agy login --status`, never exposing the email', async () => {
  const makeAgy = (name: string, statusLine: string, statusExit = 0) => {
    const bin = join(directory.path, name);
    const usage = JSON.stringify({
      command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.8, reset_time: '2026-12-26T00:00:00Z' }] }] } }
    });
    writeFileSync(bin, `#!/bin/sh
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 9
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf '%s\\n' ${JSON.stringify(statusLine)}
  exit ${statusExit}
fi
printf '%s\\n' ${JSON.stringify(usage)}
`, { mode: 0o755 });
    return bin;
  };
  const logs: unknown[] = [];
  const log = (event: string, details?: Record<string, unknown>) => logs.push({ event, details });

  const dataA = join(directory.path, 'data-a');
  const dataB = join(directory.path, 'data-b');
  const dataC = join(directory.path, 'data-c');
  const dataFail = join(directory.path, 'data-fail');

  // Pre-seed stale cache with account: null to ensure upgrade refreshes account id immediately.
  mkdirSync(join(dataA, 'acp'), { recursive: true });
  writeFileSync(join(dataA, 'acp', 'antigravity-limits.json'), JSON.stringify({
    account: null, plan: null, windows: [{ id: 'gemini-5h', label: '5 小时', usedPercent: 5, resetsAt: null, windowMinutes: 300 }], checkedAt: '2026-12-25T00:00:00.000Z'
  }));

  const quotaA = new AntigravityQuota({ command: makeAgy('agy-a', 'Signed in as Alice.Test@Example.COM (Google OAuth).'), dataDirectory: dataA, environment: async () => process.env, log });
  const quotaB = new AntigravityQuota({ command: makeAgy('agy-b', 'Signed in as alice.test@example.com (Google OAuth).'), dataDirectory: dataB, environment: async () => process.env, log });
  const quotaC = new AntigravityQuota({ command: makeAgy('agy-c', 'Signed in as bob@example.com (Google OAuth).'), dataDirectory: dataC, environment: async () => process.env, log });
  const quotaFail = new AntigravityQuota({ command: makeAgy('agy-fail', 'Error: not signed in as secret@example.com', 1), dataDirectory: dataFail, environment: async () => process.env, log });

  const [a, b, c, fail] = await Promise.all([quotaA.limits(), quotaB.limits(), quotaC.limits(), quotaFail.limits()]);
  assert.ok(a?.account?.id, 'same account gets an id even when stale cache had account: null');
  assert.equal(a?.account?.label, null, 'email is never passed as label');
  assert.equal(a?.account?.id, b?.account?.id, 'case differences produce the same irreversible id');
  assert.notEqual(a?.account?.id, c?.account?.id, 'different accounts stay distinct');
  assert.equal(fail?.account, null, 'failed login status leaves account null while still returning quota');
  assert.equal(fail?.windows.length, 1);

  const saved = readFileSync(join(dataA, 'acp', 'antigravity-limits.json'), 'utf8');
  for (const leak of ['alice.test', 'example.com', 'bob@', 'secret@']) {
    assert.ok(!saved.toLowerCase().includes(leak), `saved cache must not leak ${leak}`);
    assert.ok(!JSON.stringify([a, b, c, fail, logs]).toLowerCase().includes(leak), `output/logs must not leak ${leak}`);
  }
});

test('Antigravity compaction options and AGY_CLI_AUTO_COMPACT_OVERRIDE activate from 1.5.32 on, stay hidden before 1.5.32, and apply across restarts and forks', async () => {
  await host.close();
  const readLog = () => readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

  // 1.5.31: options hidden, capability off, env var never set.
  const oldDriver = antigravity({ FAKE_AGY_VERSION: '1.5.31' });
  host = await testHost(directory.path, [oldDriver]);
  const oldStatus = await oldDriver.status();
  assert.equal(oldStatus.capabilities.compactAt, undefined);
  assert.deepEqual(oldDriver.options?.map(option => option.key), ['defaultPermissionMode']);
  const oldTurn = await send('你好');
  await finished(oldTurn.turnId);
  assert.equal(readLog().findLast(entry => entry.newSession)?.compactAt, null);
  await host.close();

  // 1.6.4: options shown (regular default 0, coordinator default 250000), env var passed on open/reopen/fork.
  const modernDriver = antigravity({ FAKE_AGY_VERSION: '1.6.4' });
  host = await testHost(directory.path, [modernDriver]);
  const modernStatus = await modernDriver.status();
  assert.equal(modernStatus.capabilities.compactAt, true);
  assert.deepEqual(modernDriver.options?.map(option => [option.key, option.default]), [
    ['defaultPermissionMode', 'bypassPermissions'],
    ['compactAt', '0'],
    ['coordinatorCompactAt', '250000']
  ]);

  const client = await connect(host.port);
  try {
    const first = await send('甲');
    await finished(first.turnId);
    assert.equal(readLog().findLast(entry => entry.newSession)?.compactAt, null);

    await client.call('agents.configure', { agent: 'antigravity', values: { compactAt: '150000' } });
    const second = await send('乙', first.conversationId);
    await finished(second.turnId);
    assert.equal(readLog().findLast(entry => entry.resumeSession)?.compactAt, '150000');

    // Forking a conversation with compactAt starts a fresh process carrying AGY_CLI_AUTO_COMPACT_OVERRIDE.
    const forked = await host.service.send({
      requestId: crypto.randomUUID(), from: { kind: 'user' },
      fork: { conversationId: first.conversationId, throughTurnId: second.turnId },
      answerWhenRecorded: true, text: '记得什么'
    });
    await finished(forked.turnId);
    const forkLog = readLog();
    const forkCall = forkLog.findLast(entry => entry.forkSession);
    const forkResume = forkLog.findLast(entry => entry.resumeSession);
    assert.equal(forkResume?.compactAt, '150000');
    assert.notEqual(forkResume?.pid, forkCall?.pid, 'does not reuse the fork process started without the threshold env var');
  } finally {
    client.socket.close();
  }

  // Persisted version lets a fresh driver after restart honor compactAt before status() is probed.
  const afterRestart = antigravity({ FAKE_AGY_VERSION: '1.6.4' });
  assert.equal(afterRestart.capabilities.compactAt, true);
});
