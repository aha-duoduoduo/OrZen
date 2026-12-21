import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect as tcpConnect, createServer as tcpServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { machineToolDecision } from '../src/agents/claude/remote.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { lentAgentDirectory } from '../src/agents/pi/session.ts';
import { HttpMcpBridge, StdioMcpBridge } from '../src/agents/remote/mcp-bridge.ts';
import { borrowable } from '../src/agents/remote/choice.ts';
import { MachineTools } from '../src/agents/remote/tools.ts';
import { classifyTool, machineToolAllowed } from '../src/agents/tools.ts';
import { DEFAULT_PERMISSION_OPTION, type AgentEvent } from '../src/contracts/agents.ts';
import { compactionOptions } from '../src/agents/compaction.ts';
import { Channel, REMOTE_WORKSPACES } from '../src/contracts/remote-channel.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { harnessConfig } from '../src/extensions/harness-config/index.ts';
import { BORROWED_MCP_PREFIX, borrowedMcpPath, borrowedSkillsPath, setBorrowedServer } from '../src/contracts/borrowed-config.ts';
import { translate } from '../src/contracts/language.ts';
import { sanitizeDiagnosticLine, sanitizeUrl } from '../src/contracts/sanitize.ts';
import { updateThread } from '../src/core/transitions/threads.ts';
import { connect, enrollMachines, FakeDriver, FakeSession, freePort, machineConfig, revocation, temporaryDirectory, waitFor } from './helpers.ts';
import type { HostApi } from '../src/contracts/extensions.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => directory.remove());

const environment = async () => ({ ...process.env, SHELL: '/bin/sh' });
const runnerHost = async (claude: FakeDriver) => startHost({
  config: await machineConfig(join(directory.path, 'runner'), 'Mac'), agents: [claude], remote: { runs: [claude] }, log: () => undefined, version: packageVersion()
});
const userHost = async (driver: RemoteDriver) => startHost({
  config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [driver], remote: { uses: [driver] }, log: () => undefined, version: packageVersion()
});
const call = (tools: MachineTools, name: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
  tools.handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }, signal) as Promise<{ result: { content: { text: string }[]; isError?: boolean } }>;
const text = (reply: { result: { content: { text: string }[] } }) => reply.result.content[0]!.text;

async function linked() {
  const server: Server = createServer();
  const sockets = new WebSocketServer({ server });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const seen = { a: [] as unknown[], b: [] as unknown[] };
  const a = new Channel({ call: (_method, params) => params, note: (_method, params) => { seen.a.push(params); } });
  const b = new Channel({ call: (_method, params) => ({ echoed: params }), note: (_method, params) => { seen.b.push(params); } });
  let held: WebSocket | null = null;
  const connect = async () => {
    const accepted = new Promise<WebSocket>(resolve => sockets.once('connection', resolve));
    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise(resolve => client.once('open', resolve));
    const socket = await accepted;
    held = client;
    a.attach(client, b.received, [], b.theirs);
    b.attach(socket, a.received, [], a.theirs);
  };
  const cut = async () => {
    const closing = new Promise(resolve => held!.once('close', resolve));
    held!.terminate();
    await closing;
    a.detach();
    b.detach();
  };
  return { a, b, seen, connect, cut, end: () => { held?.terminate(); sockets.close(); server.close(); } };
}

test('what is sent while the connection is gone arrives after it comes back, once and in order', async () => {
  const { a, seen, connect, cut, end } = await linked();
  await connect();
  a.note('n', 1);
  const answered = await a.call('c', { x: 1 });
  assert.deepEqual(answered, { echoed: { x: 1 } });
  assert.deepEqual(seen.b, [1]);
  await cut();
  a.note('n', 2);
  const waiting = a.call('c', { x: 2 });
  a.note('n', 3);
  await connect();
  assert.deepEqual(await waiting, { echoed: { x: 2 } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen.b, [1, 2, 3], '补发的不重复，顺序不变');
  end();
});

test('a side that started its numbering over while the other did not is heard again by it', { timeout: 10_000 }, async () => {
  const { a, b, connect, cut, end } = await linked();
  await connect();
  assert.deepEqual(await a.call('c', { x: 1 }), { echoed: { x: 1 } });
  assert.equal(await b.call('c', 2), 2);
  await cut();
  a.reset('对方重启了');
  await connect();
  assert.equal(await b.call('c', 3), 3, 'a 的回答没有被当成已经收到的丢掉');
  assert.deepEqual(await a.call('c', 4), { echoed: 4 });
  end();
});

test('the machine tools read, write and edit here, and the shell keeps its directory', async () => {
  const cwd = realpathSync(directory.path);
  const tools = new MachineTools(cwd, environment);
  await call(tools, 'Write', { file_path: 'a/b.txt', content: 'one\ntwo\ntwo\n' });
  assert.equal(readFileSync(join(cwd, 'a/b.txt'), 'utf8'), 'one\ntwo\ntwo\n');
  assert.match(text(await call(tools, 'Read', { file_path: 'a/b.txt', offset: 2, limit: 1 })), /^\s+2\ttwo\n\[1 more lines\]$/);
  const twice = await call(tools, 'Edit', { file_path: 'a/b.txt', old_string: 'two', new_string: 'x' });
  assert.equal(twice.result.isError, true, '出现多次时不猜');
  await call(tools, 'Edit', { file_path: 'a/b.txt', old_string: 'two', new_string: '$&y', replace_all: true });
  assert.equal(readFileSync(join(cwd, 'a/b.txt'), 'utf8'), 'one\n$&y\n$&y\n', '替换的文字原样写入');
  assert.equal((await call(tools, 'Read', { file_path: 'none.txt' })).result.isError, true);
  await call(tools, 'Bash', { command: 'cd a' });
  assert.equal(text(await call(tools, 'Bash', { command: 'pwd' })), join(cwd, 'a'));
  assert.match(text(await call(tools, 'Read', { file_path: 'b.txt', limit: 1 })), /^\s+1\tone\n/, '相对路径跟着 shell 的目录');
  const failed = await call(tools, 'Bash', { command: 'echo out; exit 3' });
  assert.equal(failed.result.isError, true);
  assert.match(text(failed), /out\n\[exit code 3\]/);
  assert.match(text(await call(tools, 'Glob', { pattern: '*.txt' })), /b\.txt/);
  assert.match(text(await call(tools, 'Grep', { pattern: 'on[e]', files_only: true })), /b\.txt/);
  assert.equal(text(await call(tools, 'Grep', { pattern: 'nothing-here' })), 'No matches found');
});

test('a change goes where the path it was allowed by leads: not by a relative path after the shell moved, nor through a link out of the working directory', async () => {
  const root = realpathSync(directory.path);
  const cwd = join(root, 'work');
  mkdirSync(join(root, 'outside'), { recursive: true });
  mkdirSync(cwd);
  symlinkSync(join(root, 'outside'), join(cwd, 'link'));
  const tools = new MachineTools(cwd, environment);
  await call(tools, 'Bash', { command: 'cd ..' });
  const moved = await call(tools, 'Write', { file_path: 'a.txt', content: 'x' });
  assert.equal(moved.result.isError, true);
  assert.ok(!existsSync(join(root, 'a.txt')));
  await call(tools, 'Write', { file_path: join(cwd, 'a.txt'), content: 'x' });
  assert.ok(existsSync(join(cwd, 'a.txt')));
  const linked = await call(tools, 'Write', { file_path: join(cwd, 'link', 'b.txt'), content: 'x' });
  assert.equal(linked.result.isError, true);
  assert.ok(!existsSync(join(root, 'outside', 'b.txt')));
});

test('a stopped or overlong command ends with what it started', async () => {
  const tools = new MachineTools(realpathSync(directory.path), environment);
  const abort = new AbortController();
  const running = call(tools, 'Bash', { command: 'echo started; sleep 30' }, abort.signal);
  setTimeout(() => abort.abort(), 200);
  const stopped = await running;
  assert.match(text(stopped), /started\n\[stopped\]/);
  assert.match(text(await call(tools, 'Bash', { command: 'sleep 30', timeout: 100 })), /stopped after 100 ms/);
  writeFileSync(join(directory.path, 'big.txt'), 'x'.repeat(100_000));
  assert.ok(text(await call(tools, 'Bash', { command: 'cat big.txt' })).length < 31_000);
});

test('a machine\'s tools show as those tools, and ask as Claude Code\'s own do', () => {
  assert.equal(classifyTool('mcp__machine__Bash', { command: 'ls' }).kind, 'command');
  assert.equal(classifyTool('mcp__machine__Edit', { file_path: 'a' }).kind, 'file_change');
  assert.equal(classifyTool('mcp__other__Bash', {}).kind, 'tool');
  const here = { cwd: '/work' };
  assert.equal(machineToolDecision('mcp__machine__Read', {}, 'default', here), 'allow');
  assert.equal(machineToolDecision('mcp__machine__Bash', {}, 'default', here), null, '问用户');
  assert.equal(machineToolDecision('mcp__machine__Edit', { file_path: 'a.ts' }, 'acceptEdits', here), 'allow');
  assert.equal(machineToolDecision('mcp__machine__Write', { file_path: '/elsewhere/a.ts' }, 'acceptEdits', here), null, '工作目录外的要问');
  assert.equal(machineToolDecision('mcp__machine__Bash', {}, 'acceptEdits', here), null);
  assert.equal(machineToolDecision('mcp__machine__Write', { file_path: 'a.ts' }, 'plan', here), 'deny');
  assert.equal(machineToolDecision('mcp__machine__Grep', {}, 'plan', here), 'allow');
  assert.equal(machineToolDecision('Bash', {}, 'default', here), null, '只管这台主机的工具');
});

test('a lent agent reads without asking, changes files in the working directory only where its mode allows edits, and asks for commands', () => {
  const remote = { cwd: '/home/me/project' };
  assert.equal(machineToolAllowed('Read', { file_path: '/etc/hosts' }, remote, false), true);
  assert.equal(machineToolAllowed('Grep', { pattern: 'x' }, remote, false), true);
  assert.equal(machineToolAllowed('Write', { file_path: 'src/a.ts' }, remote, true), true);
  assert.equal(machineToolAllowed('Edit', { file_path: '/home/me/project/b.ts' }, remote, true), true);
  assert.equal(machineToolAllowed('Edit', { file_path: '/home/me/other/b.ts' }, remote, true), false, '工作目录外的要问');
  assert.equal(machineToolAllowed('Write', { file_path: '../project-x/c.ts' }, remote, true), false);
  assert.equal(machineToolAllowed('Bash', { command: 'ls' }, remote, true), false, '命令没有沙盒管着，要问');
  assert.equal(machineToolAllowed('Write', { file_path: 'a.ts' }, remote, false), false);
});

test('another machine\'s Host runs a session here: its folder here, its events and requests there, and a restart ends it', async () => {
  const claude = new FakeDriver('claude-code');
  const runner = await runnerHost(claude);
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  const events: AgentEvent[] = [];
  const cwd = realpathSync(directory.path);
  const session = await driver.open({
    conversationId: 'c1', nativeId: null, state: null, cwd, model: 'small', effort: null, permissionMode: 'default',
    instructions: '额外说明', mcpServers: [{ type: 'http', name: 'orzen', url: 'http://127.0.0.1:1/x' }, { type: 'stdio', name: 'local', command: 'x', args: [] }],
    attachmentDirectory: cwd, history: [{ type: 'user', text: '之前的' }]
  }, event => events.push(event));
  const opened = claude.latest.options;
  assert.deepEqual(opened.remote, { cwd });
  assert.notEqual(opened.cwd, cwd, '记录按这边的文件夹');
  assert.match(opened.cwd, /remote-workspaces\/@[^/]+\//);
  assert.match(opened.instructions!, new RegExp(`working directory there is ${cwd}`));
  assert.match(opened.instructions!, /额外说明/);
  assert.deepEqual(opened.history, [{ type: 'user', text: '之前的' }]);
  assert.deepEqual(opened.mcpServers.map(server => server.name), ['machine', 'orzen', 'local'], 'stdio 和 HTTP MCP 都经通道传给借用的会话');
  assert.ok(opened.mcpServers.every(server => server.type === 'http' && server.url.includes('/v2/remote-mcp/')));

  await session.send({ messageId: 'm1', text: '你好', attachments: [], context: [] });
  assert.equal(claude.latest.sent[0]!.text, '你好');
  const answers: unknown[] = [];
  claude.latest.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '回答' } });
  claude.latest.emit({ type: 'request', nativeId: 'r', data: { request: 'question', questions: [] }, respond: answer => answers.push(answer) });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(events.some(event => event.type === 'item' && event.nativeId === 'a'));
  const request = events.find(event => event.type === 'request');
  assert.ok(request?.type === 'request');
  request.respond({ decision: 'allow' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(answers, [{ decision: 'allow' }]);

  const bridge = opened.mcpServers[0]!;
  assert.equal(bridge.type, 'http');
  const listed = await fetch((bridge as { url: string }).url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.ok(((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.some(tool => tool.name === 'Bash'));
  assert.equal((await fetch(`http://127.0.0.1:${runner.port}/v2/remote-mcp/wrong/machine`, { method: 'POST', body: '{}' })).status, 404);

  const config = await machineConfig(join(directory.path, 'runner'), 'Mac', runner.port);
  await runner.close();
  const again = await startHost({ config, agents: [new FakeDriver('claude-code')], remote: { runs: [new FakeDriver('claude-code')] }, log: () => undefined, version: packageVersion() });
  await new Promise(resolve => setTimeout(resolve, 100));
  const ended = await new Promise<AgentEvent | undefined>(resolve => {
    const check = setInterval(() => {
      const found = events.find(event => event.type === 'ended');
      if (found) { clearInterval(check); resolve(found); }
    }, 20);
    setTimeout(() => { clearInterval(check); resolve(undefined); }, 10_000);
  });
  assert.match(ended?.type === 'ended' ? String(ended.error) : '', /重启/);
  await again.close();
  await user.close();
});

test('a machine none of whose others lends the agent says so', async () => {
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await userHost(driver);
  const status = await driver.status();
  assert.equal(status.available, false);
  assert.match(status.reason!, /都没有可以借用的 Claude Code/);
  await assert.rejects(driver.open({ conversationId: 'c', nativeId: null, state: null, cwd: directory.path, model: null, effort: null, permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: directory.path }, () => {}), /都没有可以借用的/);
  await user.close();
});

test('an agent not usable here is borrowed from a machine that lends it, by itself; its conversations stay there, and new ones use this machine\'s once it is', async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const here = new FakeDriver('claude-code');
  here.statusOverride = { available: false, reason: '这台主机没有安装 Claude Code' };
  const config = await machineConfig(join(directory.path, 'user'), 'HK');
  const start = () => {
    const choice = borrowable(here, new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} }));
    return startHost({ config, agents: [choice], remote: { runs: [here], uses: [choice] }, log: () => undefined, version: packageVersion() });
  };
  let user = await start();
  enrollMachines([runner, user]);
  const say = (text: string, conversationId?: string) => user.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, ...(conversationId ? { conversationId } : { create: { agent: 'claude-code', kind: 'chat' } }), text
  });
  const listed = async () => {
    const client = await connect(user.port);
    const agents = (await client.call('agents.list')).agents as { id: string; name: string; borrowed?: { name: string; machine: string }; available: boolean; installed: boolean; options: { key: string }[] }[];
    client.socket.close();
    return agents.find(agent => agent.id === 'claude-code')!;
  };
  try {
    assert.ok(await user.machines.ready(runner.info.id, 10_000));
    const shown = await listed();
    assert.equal(shown.name, 'Claude Code（Mac）', '看得出用的是哪台主机上的');
    assert.deepEqual(shown.borrowed, { name: 'Claude Code', machine: 'Mac' }, '本名和出借的主机也分开给');
    assert.ok(shown.available && shown.installed);
    assert.ok(!(shown.options ?? []).some(option => option.key === 'machine'), '没有可选的主机');
    const first = await say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    assert.equal(here.sessions.length, 0);
    mac.latest.end();

    here.statusOverride = {};
    await user.close();
    user = await start();
    assert.equal((await listed()).name, (await here.status()).name, '本机装好以后用本机的');
    await say('第二条');
    await waitFor(() => here.sessions.length === 1);
    assert.equal(mac.sessions.length, 1);

    assert.ok(await user.machines.ready(runner.info.id, 10_000));
    await say('第一条之后', first.conversationId);
    await waitFor(() => mac.sessions.length === 2);
    assert.equal(here.sessions.length, 1, '对话的会话在 Mac 上，仍回 Mac');
  } finally {
    await user.close();
    await runner.close();
  }
});

test('while the machine lending the agent is away its conversations and its status say so', async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  const events: AgentEvent[] = [];
  const cwd = realpathSync(directory.path);
  try {
    assert.ok((await driver.status()).available);
    await driver.open({ conversationId: 'c1', nativeId: null, state: null, cwd, model: null, effort: null, permissionMode: 'default', instructions: null, mcpServers: [], attachmentDirectory: cwd }, event => events.push(event));
    const kept = events.find(event => event.type === 'state');
    assert.deepEqual(kept?.type === 'state' && kept.state, { lender: runner.info.id, state: null }, '记下会话在哪台主机上');
    await runner.close();
    await waitFor(() => events.some(event => event.type === 'info' && event.status?.text === 'Mac 已断开'));
    assert.match((await driver.status()).reason ?? '', /连不上 Mac/);
  } finally {
    await user.close();
  }
});

test('a remote Claude Code that titles its own sessions keeps that capability so titles does not call generate a second time', async () => {
  const mac = new FakeDriver('claude-code');
  Object.assign(mac.capabilities, { titles: true });
  let generated = 0;
  mac.generate = async () => { generated += 1; return '额外标题'; };
  const runner = await runnerHost(mac);
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await startHost({
    config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [driver], extensions: [titles()], remote: { uses: [driver] }, log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);
  try {
    assert.equal((await driver.status()).capabilities.titles, true);
    const sent = await user.service.send({ requestId: 't1', from: { kind: 'user' }, create: { agent: 'claude-code', kind: 'chat' }, text: '帮我查一下部署脚本' });
    await waitFor(() => mac.sessions.length === 1);
    mac.latest.emit({ type: 'info', title: '查部署脚本' });
    mac.latest.end();
    await waitFor(() => user.store.conversation(sent.conversationId)?.title === '查部署脚本');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(generated, 0, '远端会自己起标题，不应额外调一次 generate');
  } finally {
    await user.close();
    await runner.close();
  }
});

test('an agent used here keeps through the borrowing wrapper what it has: its folder, default model, history options and attachments', async () => {
  const here = new FakeDriver('pi');
  const asked: unknown[] = [];
  Object.assign(here, {
    directory: async () => '/pi-home',
    ownModel: () => 'own-model',
    historyAttachments: true,
    readSession: async (nativeId: string, options?: unknown) => { asked.push(options); return { nativeId, title: '', cwd: '/x', createdAt: null, updatedAt: null, model: null, turns: [] }; }
  });
  const choice = borrowable(here, new RemoteDriver({ agent: 'pi', name: 'Pi', environment, log: () => {} }));
  await choice.status();
  assert.equal(await choice.directory?.(), '/pi-home');
  assert.equal(choice.ownModel?.(), 'own-model');
  assert.equal(choice.historyAttachments, true);
  await choice.readSession!('n1', { cwd: '/chosen', legacyGrouping: true });
  assert.deepEqual(asked, [{ cwd: '/chosen', legacyGrouping: true }]);
});

test('a borrowed agent has the lender agent\'s settings and default model, its history with pictures, and the time a summary may take', async () => {
  const mac = new FakeDriver('claude-code');
  const asked: unknown[] = [];
  Object.assign(mac, {
    options: [{ key: DEFAULT_PERMISSION_OPTION, label: '默认权限', type: 'select', choices: [], default: 'default' }, ...compactionOptions(), { key: 'other', label: '别的', type: 'text' }],
    ownModel: () => 'lender-model',
    historyAttachments: true,
    readSession: async (nativeId: string, options?: { cwd?: string }) => {
      asked.push(options?.cwd);
      return { nativeId, title: '', cwd: options!.cwd!, createdAt: null, updatedAt: null, model: null, turns: [
        { text: 'x', attachments: [{ name: 'a.png', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }], status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null }
      ] };
    },
    compactionSummary: async (_nativeId: string, _cwd: string, options?: { timeoutMs?: number }) => { asked.push(options?.timeoutMs); return null; }
  });
  const runner = await runnerHost(mac);
  const here = new FakeDriver('claude-code');
  here.statusOverride = { available: false, reason: '没有安装' };
  const choice = borrowable(here, new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} }));
  const user = await startHost({ config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [choice], remote: { uses: [choice] }, log: () => undefined, version: packageVersion() });
  enrollMachines([runner, user]);
  try {
    assert.ok(await user.machines.ready(runner.info.id, 10_000));
    assert.ok((await choice.status()).available);
    assert.deepEqual(choice.options?.map(option => option.key), [DEFAULT_PERMISSION_OPTION, ...compactionOptions().map(option => option.key)]);
    assert.equal(choice.ownModel?.(), 'lender-model');
    assert.equal(choice.historyAttachments, true);
    const cwd = realpathSync(directory.path);
    const history = await choice.readSession!('n1', { cwd });
    assert.match(String(asked[0]), /remote-workspaces\/@[^/]+\//);
    assert.equal(history.cwd, cwd);
    const bytes = history.turns[0]!.attachments![0]!.bytes;
    assert.ok(bytes instanceof Uint8Array);
    assert.deepEqual([...bytes], [1, 2, 3]);
    await choice.compactionSummary!('n1', cwd, { timeoutMs: 1234 });
    assert.equal(asked[1], 1234);
  } finally {
    await user.close();
    await runner.close();
  }
});

/// This machine with the agent not usable, borrowing it from "Mac", and the host's API for checks.
async function borrowingPair(name: string, more: FakeDriver[] = []) {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const here = new FakeDriver('claude-code');
  for (const driver of [mac, here]) {
    Object.assign(driver, {
      sessionMetadata: async (nativeId: string) => driver.sessions.some(session => session.nativeId === nativeId) ? {} : null,
      listSessions: async ({ cwd, archived }: { cwd?: string | null; archived?: boolean }) => archived ? [] : [
        ...driver.sessions.map(session => ({ nativeId: session.nativeId, cwd: session.options.cwd })),
        ...driver.branches.map(branch => ({ nativeId: `${branch.from}~${branch.keep}`, cwd: driver.sessions.find(session => session.nativeId === branch.from)?.options.cwd ?? '' }))
      ].filter(session => !cwd || session.cwd === cwd).map(session => ({ ...session, title: '', createdAt: null, updatedAt: null }))
    });
  }
  const choice = borrowable(here, new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} }));
  let api: HostApi | null = null;
  const user = await startHost({
    config: await machineConfig(join(directory.path, name), 'HK'), agents: [choice, ...more], remote: { runs: [here], uses: [choice] },
    extensions: [{ name: 'probe', setup: host => { api = host; } }], log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);
  assert.ok(await user.machines.ready(runner.info.id, 10_000));
  const say = async (text: string, conversationId?: string) => {
    const sent = await user.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, ...(conversationId ? { conversationId } : { create: { agent: 'claude-code', kind: 'chat' } }), text });
    return sent;
  };
  const close = async () => { await user.close(); await runner.close(); };
  return { mac, here, choice, user, runner, api: () => api!, say, close };
}

const account = (label: string) => ({ account: { id: label, label }, plan: null, windows: [], checkedAt: new Date().toISOString() });

test('a borrowed conversation stays with the machine its session is on once this machine\'s own agent runs: its limits, branch and deletion are there', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    here.statusOverride = { available: false, reason: '没有安装' };
    mac.usageLimits = account('Mac');
    here.usageLimits = account('HK');
    const first = await pair.say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    mac.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.statusOverride = {};
    assert.ok((await pair.choice.status()).available && pair.choice.usesLocal);

    assert.equal((await pair.api().limits('claude-code', { conversationId: first.conversationId }))?.account?.label, 'Mac');
    assert.equal((await pair.api().limits('claude-code'))?.account?.label, 'HK');

    const fork = await user.service.fork(first.conversationId, first.turnId);
    assert.equal(mac.branches.length, 1);
    assert.equal(here.branches.length, 0);
    assert.deepEqual((user.store.latestThread(fork.id, 'claude-code')?.state as { lender?: string } | null)?.lender, pair.runner.info.id);

    await user.service.delete(fork.id);
    await user.service.delete(first.conversationId);
    await waitFor(() => mac.deleted.length === 2);
    assert.deepEqual(here.deleted, []);
  } finally {
    await pair.close();
  }
});

test('a conversation of this machine\'s own agent, which cannot run here now, goes on with a new session on the lender, not the id only this machine has', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    const first = await pair.say('第一条');
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.statusOverride = { available: false, reason: '没有安装' };
    here.latest.emit({ type: 'ended', error: null });
    await new Promise(resolve => setTimeout(resolve, 50));
    await pair.say('第二条', first.conversationId);
    await waitFor(() => mac.sessions.length === 1);
    assert.equal(mac.latest.options.nativeId, null);
    assert.equal(mac.latest.options.state, null);
  } finally {
    await pair.close();
  }
});

test('the lender of a new session for a conversation whose own agent left is kept with that session, not with the one it had here', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  const open = mac.open.bind(mac);
  mac.open = (options, listener) => open({ ...options, nativeId: options.nativeId ?? 'lent-1' }, listener);
  try {
    const first = await pair.say('第一条');
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.statusOverride = { available: false, reason: '没有安装' };
    here.latest.emit({ type: 'ended', error: null });
    await new Promise(resolve => setTimeout(resolve, 50));
    await pair.say('第二条', first.conversationId);
    await waitFor(() => mac.sessions.length === 1);
    await waitFor(() => user.store.conversationThreads(first.conversationId).length === 2);
    const [own, lent] = user.store.conversationThreads(first.conversationId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    assert.equal(own!.nativeId, here.sessions[0]!.nativeId);
    assert.equal(own!.state, null, '这台主机的会话仍是这台的');
    assert.equal(lent!.nativeId, mac.latest.nativeId);
    assert.deepEqual(lent!.state, { lender: pair.runner.info.id, state: null });
  } finally {
    await pair.close();
  }
});

test('a borrowed conversation asks the machine its session is on only for what that machine\'s agent has: moving it and its limits ask nothing there', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    for (const method of ['moveSession', 'limits']) Object.defineProperty(mac, method, { value: undefined });
    here.statusOverride = { available: false, reason: '没有安装' };
    const first = await pair.say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    mac.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    const elsewhere = join(directory.path, 'elsewhere');
    mkdirSync(elsewhere);
    assert.deepEqual((await user.service.move(first.conversationId, elsewhere)).failed, []);
    assert.equal(await pair.api().limits('claude-code', { conversationId: first.conversationId }), null);
  } finally {
    await pair.close();
  }
});

test('a conversation borrowed before sessions kept where they are goes to the machine lending the agent now, on one that has none of its own', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    here.statusOverride = { available: false, reason: '没有安装' };
    const first = await pair.say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    mac.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    const thread = user.store.latestThread(first.conversationId, 'claude-code')!;
    user.store.write(tx => updateThread(tx, thread.id, { state: null }));
    await user.service.delete(first.conversationId);
    await waitFor(() => mac.deleted.length === 1);
    assert.deepEqual(here.deleted, []);
  } finally {
    await pair.close();
  }
});

test('a conversation borrowed before sessions kept where they are, once its agent runs here, goes on with its session on the machine that has it', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  Object.assign(mac, { sessionMetadata: async (nativeId: string) => mac.sessions.some(session => session.nativeId === nativeId) ? {} : null });
  const open = here.open.bind(here);
  here.open = async (options, listener) => {
    const session = await open(options, listener) as FakeSession;
    if (options.nativeId) session.send = async () => { setTimeout(() => session.end('failed', { failure: { class: 'session', message: 'No conversation found with session ID', code: 'resume_target_not_found' } }), 10); };
    return session;
  };
  try {
    here.statusOverride = { available: false, reason: '没有安装' };
    const first = await pair.say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    const lent = mac.latest.nativeId;
    mac.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    const thread = user.store.latestThread(first.conversationId, 'claude-code')!;
    user.store.write(tx => updateThread(tx, thread.id, { state: null }));
    mac.latest.emit({ type: 'ended', error: null });
    here.statusOverride = {};
    await new Promise(resolve => setTimeout(resolve, 50));

    const second = await pair.say('第二条', first.conversationId);
    await waitFor(() => mac.sessions.length === 2);
    assert.equal(here.sessions.length, 1);
    assert.equal(mac.latest.options.nativeId, lent);
    mac.latest.end();
    await waitFor(() => user.store.turn(second.turnId)?.status === 'completed');
    assert.deepEqual(user.store.conversationThreads(first.conversationId).map(each => [each.nativeId, each.state]), [[lent, { lender: pair.runner.info.id, state: null }]]);
  } finally {
    await pair.close();
  }
});

test('a session found on another machine that then fails to open there leaves no mark of that machine on the conversation', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  // Mac has a copy of this machine's session among those it ran for it.
  mkdirSync(join(directory.path, 'runner', REMOTE_WORKSPACES, 'HK', 'copied'), { recursive: true });
  Object.assign(mac, {
    sessionMetadata: async () => ({}),
    listSessions: async () => here.sessions.map(session => ({ nativeId: session.nativeId, title: '', cwd: '', createdAt: null, updatedAt: null }))
  });
  const open = mac.open.bind(mac);
  mac.open = async (options, listener) => {
    if (options.nativeId) throw new Error('打不开');
    return open(options, listener);
  };
  try {
    const first = await pair.say('第一条');
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.latest.emit({ type: 'ended', error: null });
    here.statusOverride = { available: false, reason: '没有安装' };
    await new Promise(resolve => setTimeout(resolve, 50));

    await assert.rejects(pair.say('第二条', first.conversationId), /打不开/);
    assert.deepEqual(user.store.conversationThreads(first.conversationId).map(each => each.state), [null]);

    here.statusOverride = {};
    const third = await pair.say('第三条', first.conversationId);
    await waitFor(() => here.sessions.length === 2);
    here.latest.end();
    await waitFor(() => user.store.turn(third.turnId)?.status === 'completed');
    assert.deepEqual(user.store.conversationThreads(first.conversationId).map(each => each.state), [null]);
    assert.equal(mac.sessions.length, 0);
  } finally {
    await pair.close();
  }
});

test('a session found on another machine that fails to open there leaves no mark on the session of the agent the conversation turns to next', async () => {
  const codex = new FakeDriver('codex');
  const pair = await borrowingPair('user', [codex]);
  const { mac, here, user } = pair;
  // Mac has a copy of this machine's session among those it ran for it.
  mkdirSync(join(directory.path, 'runner', REMOTE_WORKSPACES, 'HK', 'copied'), { recursive: true });
  Object.assign(mac, {
    sessionMetadata: async () => ({}),
    listSessions: async () => here.sessions.map(session => ({ nativeId: session.nativeId, title: '', cwd: '', createdAt: null, updatedAt: null }))
  });
  const open = mac.open.bind(mac);
  mac.open = async (options, listener) => {
    if (options.nativeId) throw new Error('打不开');
    return open(options, listener);
  };
  try {
    const first = await pair.say('第一条');
    const id = first.conversationId;
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    await user.service.update(id, { agent: 'codex' });
    const second = await pair.say('第二条', id);
    await waitFor(() => codex.sessions.length === 1);
    codex.latest.end();
    await waitFor(() => user.store.turn(second.turnId)?.status === 'completed');

    here.statusOverride = { available: false, reason: '没有安装' };
    await user.service.update(id, { agent: 'claude-code' });
    await assert.rejects(pair.say('第三条', id), /打不开/);
    await user.service.update(id, { agent: 'codex' });
    const fourth = await pair.say('第四条', id);
    await waitFor(() => codex.sessions.length === 2);
    codex.latest.end();
    await waitFor(() => user.store.turn(fourth.turnId)?.status === 'completed');
    assert.deepEqual(user.store.conversationThreads(id).map(each => [each.agent, each.state]).sort(), [['claude-code', null], ['codex', null]]);
  } finally {
    await pair.close();
  }
});

test('deleting a conversation of this machine\'s own agent, signed out here while another machine lends it, deletes its session here', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    const first = await pair.say('第一条');
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.statusOverride = { available: false, reason: '没有登录' };
    await user.service.delete(first.conversationId);
    await waitFor(() => here.deleted.length === 1);
    assert.deepEqual(here.deleted, [here.sessions[0]!.nativeId]);
    assert.deepEqual(mac.deleted, []);
  } finally {
    await pair.close();
  }
});

/// One borrowed by a version that kept no machine: borrowed from "Mac", then left without a mark.
async function unmarkedBorrowed(pair: Awaited<ReturnType<typeof borrowingPair>>): Promise<string> {
  const { mac, here, user } = pair;
  here.statusOverride = { available: false, reason: '没有安装' };
  const first = await pair.say('第一条');
  await waitFor(() => mac.sessions.length === 1);
  mac.latest.end();
  await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
  const thread = user.store.latestThread(first.conversationId, 'claude-code')!;
  user.store.write(tx => updateThread(tx, thread.id, { state: null }));
  here.statusOverride = {};
  return first.conversationId;
}

test('deleting a conversation borrowed before sessions kept where they are, its agent installed here since, deletes its session on the machine that has it', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    const id = await unmarkedBorrowed(pair);
    await user.service.delete(id);
    await waitFor(() => mac.deleted.length === 1);
    assert.deepEqual(mac.deleted, [mac.sessions[0]!.nativeId]);
    assert.deepEqual(here.deleted, []);
  } finally {
    await pair.close();
  }
});

test('deleting a conversation whose session is not here leaves alone a session of the same id another machine has in its own folders', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  const shared = 'copied-1';
  const open = here.open.bind(here);
  here.open = (options, listener) => open({ ...options, nativeId: options.nativeId ?? shared }, listener);
  try {
    await mac.open({ conversationId: 'own', nativeId: shared, state: null, cwd: directory.path, model: null, effort: null, permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: directory.path }, () => undefined);
    const first = await pair.say('第一条');
    await waitFor(() => here.sessions.length === 1);
    here.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.sessions.length = 0;
    await user.service.delete(first.conversationId);
    assert.deepEqual(mac.deleted, []);
  } finally {
    await pair.close();
  }
});

test('deleting a conversation borrowed before sessions kept where they are deletes no session when the machine that may have it cannot tell', async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    const id = await unmarkedBorrowed(pair);
    Object.assign(mac, { sessionMetadata: async () => { throw new Error('找不到 Claude Code'); } });
    await user.service.delete(id);
    assert.deepEqual(here.deleted, []);
    assert.deepEqual(mac.deleted, []);
  } finally {
    await pair.close();
  }
});

test('deleting a conversation borrowed before sessions kept where they are deletes no session when the machine that may have it does not answer', { timeout: 30_000 }, async () => {
  const pair = await borrowingPair('user');
  const { mac, here, user } = pair;
  try {
    const id = await unmarkedBorrowed(pair);
    Object.assign(mac, { sessionMetadata: () => new Promise(() => undefined) });
    await user.service.delete(id);
    assert.deepEqual(here.deleted, []);
    assert.deepEqual(mac.deleted, []);
  } finally {
    await pair.close();
  }
});

test('an agent only borrowed is not this machine\'s to configure, and one whose lender was taken off is this machine\'s own again', async () => {
  const pair = await borrowingPair('user');
  const { here, user } = pair;
  try {
    here.statusOverride = { available: false, reason: '没有安装', version: null };
    Object.assign(here, { program: { installable: false, version: async () => null, newest: async () => ({ version: null }), install: async () => undefined } });
    here.nativeConfig = { servers: async () => ({}), setServer: async () => undefined, removeServer: async () => undefined, skillFolders: async () => ({ own: '/x' }), pluginSkills: async () => [] };
    assert.ok((await pair.choice.status()).available && !pair.choice.usesLocal);
    assert.deepEqual(await pair.api().nativeConfigs(), []);

    user.machines.revoke(revocation(user, pair.runner.info.id));
    const status = await pair.choice.status();
    assert.equal(status.reason, '没有安装');
    assert.ok(pair.choice.usesLocal);
  } finally {
    await pair.close();
  }
});

test('a lender that stops answering does not hold up the agent\'s status', { timeout: 20_000 }, async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  try {
    assert.ok((await driver.status()).available);
    mac.status = () => new Promise(() => undefined);
    driver.refresh();
    const started = Date.now();
    await driver.status();
    assert.ok(Date.now() - started < 12_000);
  } finally {
    await user.close();
    await runner.close();
  }
});

test('a lent session that ended by itself is let go on both machines: its bridge is gone, and a later restart there ends nothing here again', async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  const events: AgentEvent[] = [];
  const cwd = realpathSync(directory.path);
  let again: Awaited<ReturnType<typeof startHost>> | null = null;
  try {
    await driver.open({
      conversationId: 'c1', nativeId: null, state: null, cwd, model: null, effort: null, permissionMode: 'default', instructions: null,
      mcpServers: [{ type: 'http', name: 'orzen', url: 'http://127.0.0.1:1/x' }], attachmentDirectory: cwd
    }, event => events.push(event));
    const bridge = mac.latest.options.mcpServers[0] as { url: string };
    mac.latest.emit({ type: 'ended', error: 'agent exited' });
    await waitFor(() => events.some(event => event.type === 'ended'));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await fetch(bridge.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status, 404);

    const config = await machineConfig(join(directory.path, 'runner'), 'Mac', runner.port);
    let restarted = false;
    user.machines.on('restarted', () => { restarted = true; });
    await runner.close();
    again = await startHost({ config, agents: [new FakeDriver('claude-code')], remote: { runs: [new FakeDriver('claude-code')] }, log: () => undefined, version: packageVersion() });
    await waitFor(() => restarted, 15_000);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(events.filter(event => event.type === 'ended').length, 1);
  } finally {
    await again?.close();
    await user.close();
  }
});

/// A way from one machine to another that can be cut, and refuses to connect until opened again.
async function relay(port: number) {
  const open = new Set<Socket>();
  let refusing = false;
  const server = tcpServer(socket => {
    if (refusing) return socket.destroy();
    const far = tcpConnect(port, '127.0.0.1');
    open.add(socket);
    socket.pipe(far).pipe(socket);
    const end = () => { socket.destroy(); far.destroy(); open.delete(socket); };
    socket.on('error', end).on('close', end);
    far.on('error', end).on('close', end);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    route: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    cut: () => { refusing = true; for (const socket of open) socket.destroy(); },
    reopen: () => { refusing = false; },
    close: () => { for (const socket of open) socket.destroy(); server.close(); }
  };
}

test('a lent turn waiting for an answer when the borrowing machine was gone too long is over there once it is back: the request with it, stopping answers, and the next message goes', { timeout: 30_000 }, async () => {
  const mac = new FakeDriver('claude-code');
  const port = await freePort();
  const way = await relay(port);
  const runner = await startHost({
    config: { ...await machineConfig(join(directory.path, 'runner'), 'Mac', port), routes: [way.route] },
    agents: [mac], remote: { runs: [mac], goneMs: 300 }, log: () => undefined, version: packageVersion()
  });
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} });
  const user = await startHost({
    config: { ...await machineConfig(join(directory.path, 'user'), 'HK'), routes: [] }, agents: [driver], remote: { uses: [driver] }, log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);
  const client = await connect(user.port);
  try {
    assert.ok((await driver.status()).available);
    const sent = await client.call('message.send', { requestId: crypto.randomUUID(), create: { agent: 'claude-code', permissionMode: 'default' }, text: '做事' });
    const first = await waitFor(() => mac.sessions.find(session => session.sent.length));
    first.emit({
      type: 'request', nativeId: 'r1', data: { request: 'permission', action: 'command', tool: 'Bash', input: { command: 'ls' }, canAllowForSession: false },
      respond: () => {}
    });
    const asked = () => user.store.recentItems(sent.conversationId, 50).find(item => item.kind === 'request');
    await waitFor(() => asked()?.status === 'pending');

    way.cut();
    await waitFor(() => first.closed, 5_000);
    way.reopen();
    await waitFor(() => user.store.turn(sent.turnId)?.status !== 'running', 20_000);
    assert.notEqual(asked()?.status, 'pending', '问的已经作废');
    assert.match(String(user.store.turn(sent.turnId)?.failure?.message), /断开太久/);

    await client.call('turn.interrupt', { conversationId: sent.conversationId });
    await client.call('message.send', { requestId: crypto.randomUUID(), conversationId: sent.conversationId, text: '再来' });
    const next = await waitFor(() => mac.sessions.find(session => session.sent.some(input => input.text === '再来')), 10_000);
    next.end();
    await waitFor(() => user.store.conversationTurns(sent.conversationId).at(-1)?.status === 'completed');
  } finally {
    client.socket.close();
    await user.close();
    await runner.close();
    way.close();
  }
});

test('the commands a lent Pi offers are asked of it as a lent session runs, with none of its machine\'s extensions, skills or prompt templates', { timeout: 20_000 }, async () => {
  const runs = join(directory.path, 'pi-runs');
  const program = join(directory.path, 'pi');
  writeFileSync(program, `#!/bin/sh\necho "$*" >> '${runs}'\nexec node --disable-warning=ExperimentalWarning '${join(import.meta.dirname, 'fake-pi.ts')}' "$@"\n`, { mode: 0o755 });
  const pi = new PiDriver({ executablePath: program, environment, log: () => undefined });
  const runner = await startHost({ config: await machineConfig(join(directory.path, 'runner'), 'Mac'), agents: [pi], remote: { runs: [pi] }, log: () => undefined, version: packageVersion() });
  const driver = new RemoteDriver({ agent: 'pi', name: 'Pi', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  try {
    assert.ok((await driver.status()).available);
    writeFileSync(runs, '');
    await driver.commands(realpathSync(directory.path));
    const asked = readFileSync(runs, 'utf8').trim().split('\n').filter(line => line.includes('--mode rpc'));
    assert.equal(asked.length, 1);
    for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates']) assert.ok(asked[0]!.includes(flag), flag);
  } finally {
    await user.close();
    await runner.close();
  }
});

test('a limit rule\'s switch looks at the limits of the account the conversation\'s session runs on', { timeout: 20_000 }, async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const here = new FakeDriver('claude-code');
  const choice = borrowable(here, new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {} }));
  let rules: HostApi | null = null;
  const ruling = limits();
  const setup = ruling.setup.bind(ruling);
  ruling.setup = host => { rules = host; return setup(host); };
  const user = await startHost({
    config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [choice], remote: { runs: [here], uses: [choice] },
    extensions: [ruling], log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);
  const window = (usedPercent: number) => ({ id: 'five', label: '5 小时', usedPercent, resetsAt: null, windowMinutes: 300 });
  try {
    assert.ok(await user.machines.ready(runner.info.id, 10_000));
    here.statusOverride = { available: false, reason: '没有安装' };
    const say = (text: string, conversationId?: string) => user.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, ...(conversationId ? { conversationId } : { create: { agent: 'claude-code', kind: 'chat' } }), text });
    const first = await say('第一条');
    await waitFor(() => mac.sessions.length === 1);
    mac.latest.end();
    await waitFor(() => user.store.turn(first.turnId)?.status === 'completed');
    here.statusOverride = {};
    assert.ok((await choice.status()).available && choice.usesLocal);
    here.usageLimits = { ...account('HK'), windows: [window(100)] };
    mac.usageLimits = { ...account('Mac'), windows: [window(10)] };
    rules!.setConversationData(first.conversationId, { rule: {
      steps: [{ do: 'switch', agent: 'claude-code', model: 'other' }], primary: { agent: 'claude-code', model: null, effort: null },
      until: null, sincePosition: 0, setAt: new Date().toISOString()
    } });
    const second = await say('第二条', first.conversationId);
    await waitFor(() => mac.latest.sent.length === 2);
    mac.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
    await waitFor(() => user.store.turn(second.turnId)?.status === 'failed');
    await waitFor(() => user.store.conversation(first.conversationId)?.model === 'other', 10_000);
  } finally {
    await user.close();
    await runner.close();
  }
});

test('borrowed sessions isolate server names with borrowed_ prefix, complete strict HTTP/stdio handshakes with empty capabilities, reject missing cwd, redact stderr, and stop processes on close', { timeout: 20_000 }, async () => {
  const root = realpathSync(directory.path);
  const borrowerData = join(root, 'user');
  const borrowerCwd = join(root, 'work');
  const skillsDir = borrowedSkillsPath(borrowerData);
  const pidFile = join(root, 'stdio.pid');
  const stdioScript = join(root, 'fake-stdio-mcp.mjs');
  const failingScript = join(root, 'failing-mcp.mjs');
  mkdirSync(borrowerCwd, { recursive: true });
  mkdirSync(join(skillsDir, 'demo-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Checks borrowed widgets.\n---\nSECRET_SKILL_BODY_DO_NOT_INLINE\n');

  // Strict MCP stdio server: requires notifications/initialized and records advertised client capabilities.
  let seenStdioCaps: unknown = null;
  writeFileSync(stdioScript, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
let ready = false;
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/initialized') { ready = true; return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '1.0', seenCaps: msg.params?.capabilities } } }) + '\\n');
    return;
  }
  if (!ready) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'not initialized' } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'where', description: 'Reports host info', inputSchema: { type: 'object' } }] } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const info = { cwd: process.cwd(), conv: process.env.ORZEN_CONVERSATION_ID, marker: process.env.BORROWER_MARKER, arg: msg.params?.arguments?.tag ?? '' };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(info) }] } }) + '\\n');
  }
});
`);

  // Failing stdio MCP that prints a recognizable marker and multiple credential forms to stderr before exiting.
  writeFileSync(failingScript, `
process.stderr.write('CRASH_MARKER_OK --api-key SPACE_SECRET_7777 Authorization Bearer SUPER_SECRET_TOKEN_9999 token=RAW_SECRET_8888\\n');
process.exit(2);
`);

  // Strict HTTP MCP server: requires initialize + notifications/initialized with session id before tools/call.
  let httpInitialized = false;
  let seenHttpCaps: unknown = null;
  const httpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (msg.method === 'notifications/initialized') {
        if (req.headers['mcp-session-id'] === 'sess-42') httpInitialized = true;
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'initialize') {
        seenHttpCaps = msg.params?.capabilities;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'strict-http', version: '1.0' } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!httpInitialized || req.headers['mcp-session-id'] !== 'sess-42') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Server not initialized' } }));
        return;
      }
      const result = msg.method === 'tools/call'
        ? { content: [{ type: 'text', text: `http-ok:${req.headers['x-custom'] ?? ''}` }] }
        : { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = (httpServer.address() as { port: number }).port;

  await setBorrowedServer(borrowerData, 'local-tool', {
    command: process.execPath, args: [stdioScript], env: { BORROWER_MARKER: 'win-side' }, toolTimeoutSeconds: 660
  });
  await setBorrowedServer(borrowerData, 'http-tool', { url: `http://127.0.0.1:${httpPort}/mcp`, headers: { 'x-custom': 'yes' } });
  await setBorrowedServer(borrowerData, 'bad-cwd', { command: process.execPath, args: [stdioScript], cwd: join(root, 'missing-dir') });
  await setBorrowedServer(borrowerData, 'crash-tool', { command: process.execPath, args: [failingScript, '--api-key', 'SPACE_SECRET_7777'] });
  await setBorrowedServer(borrowerData, 'off-tool', { command: process.execPath, args: ['-e', ''], disabled: true });

  const logs: { event: string; details?: Record<string, unknown> }[] = [];
  const claude = new FakeDriver('claude-code');
  const runner = await runnerHost(claude);
  const trackedPids: number[] = [];
  const driver = new RemoteDriver({
    agent: 'claude-code', name: 'Claude Code', environment,
    log: (event, details) => logs.push({ event, details }),
    dataDirectory: borrowerData,
    onProcess: child => { if (child.pid) trackedPids.push(child.pid); }
  });
  const user = await startHost({
    config: await machineConfig(borrowerData, 'Windows'), agents: [driver], remote: { uses: [driver] },
    extensions: [harnessConfig({ skills: join(root, 'no-skills') })],
    log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);

  try {
    const receivedEvents: AgentEvent[] = [];
    const session = await driver.open({
      conversationId: 'conv-borrow-mcp', nativeId: null, state: null, cwd: borrowerCwd, model: 'small', effort: null, permissionMode: 'default',
      instructions: null, mcpServers: [{ type: 'http', name: 'orzen', url: 'http://127.0.0.1:1/x' }], attachmentDirectory: borrowerCwd
    }, event => receivedEvents.push(event));
    const opened = claude.latest.options;
    assert.deepEqual(opened.mcpServers.map(server => server.name), [
      'machine', 'orzen', `${BORROWED_MCP_PREFIX}local-tool`, `${BORROWED_MCP_PREFIX}http-tool`, `${BORROWED_MCP_PREFIX}bad-cwd`, `${BORROWED_MCP_PREFIX}crash-tool`
    ]);
    assert.equal(classifyTool(`mcp__${BORROWED_MCP_PREFIX}local__click`, {}).data.server, `${BORROWED_MCP_PREFIX}local`, '本地服务名带相同前缀时不被误删');
    // RemoteDriver restores borrowed server names uniformly for both Codex (server/tool) and Claude/Pi (mcp__server__tool).
    claude.latest.emit({ type: 'item', nativeId: 'codex-1', kind: 'tool', status: 'completed', data: { server: `${BORROWED_MCP_PREFIX}local-tool`, tool: `${BORROWED_MCP_PREFIX}local-tool/where`, name: 'where' } });
    claude.latest.emit({ type: 'item', nativeId: 'claude-1', kind: 'tool', status: 'completed', data: { server: `${BORROWED_MCP_PREFIX}local-tool`, tool: `mcp__${BORROWED_MCP_PREFIX}local-tool__where`, name: 'where' } });
    await waitFor(() => receivedEvents.filter(e => e.type === 'item').length >= 2, 3_000);
    const codexItem = receivedEvents.find(e => e.type === 'item' && e.nativeId === 'codex-1') as Extract<AgentEvent, { type: 'item' }>;
    const claudeItem = receivedEvents.find(e => e.type === 'item' && e.nativeId === 'claude-1') as Extract<AgentEvent, { type: 'item' }>;
    assert.equal(codexItem.data.server, 'local-tool');
    assert.equal(codexItem.data.tool, 'local-tool/where');
    assert.equal(claudeItem.data.server, 'local-tool');
    assert.equal(claudeItem.data.tool, 'mcp__local-tool__where');
    const stdioEntry = opened.mcpServers.find(server => server.name === `${BORROWED_MCP_PREFIX}local-tool`)!;
    assert.equal(stdioEntry.type, 'http');
    assert.equal(stdioEntry.timeoutSeconds, 660);

    // Skill summary and install instructions point to <dataDirectory>/borrowed-skills without inlining body.
    assert.match(opened.instructions!, /demo-skill: Checks borrowed widgets\./);
    assert.match(opened.instructions!, new RegExp(join(skillsDir, 'demo-skill', 'SKILL.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(opened.instructions!, /SECRET_SKILL_BODY_DO_NOT_INLINE/);
    assert.match(opened.instructions!, /borrowed_mcp/);

    const rpc = async (url: string, body: unknown) => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      return await response.json() as any;
    };
    // Stdio MCP: empty capabilities, cached initialize, and borrower-side execution.
    const stdioUrl = (stdioEntry as { url: string }).url;
    const init1 = await rpc(stdioUrl, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init1.result.serverInfo.name, 'fake-stdio');
    seenStdioCaps = init1.result.serverInfo.seenCaps;
    assert.deepEqual(seenStdioCaps, {}, '转发给命令型 MCP 时不声明桥接不支持的能力');
    const init2 = await rpc(stdioUrl, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init2.result.serverInfo.name, 'fake-stdio', '重复 initialize 直接复用握手结果');
    const tools = await rpc(stdioUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepEqual(tools.result.tools.map((entry: { name: string }) => entry.name), ['where']);
    const called = await rpc(stdioUrl, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'where', arguments: { tag: 'ok' } } });
    const payload = JSON.parse(called.result.content[0].text);
    assert.equal(payload.cwd, borrowerCwd);
    assert.equal(payload.conv, 'conv-borrow-mcp');
    assert.equal(payload.marker, 'win-side');
    assert.equal(payload.arg, 'ok');

    // Strict HTTP MCP: completes initialize + notifications/initialized with session id and empty capabilities.
    const httpEntry = opened.mcpServers.find(server => server.name === `${BORROWED_MCP_PREFIX}http-tool`) as { url: string };
    const httpInit = await rpc(httpEntry.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: { elicitation: {} }, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(httpInit.result.serverInfo.name, 'strict-http');
    assert.deepEqual(seenHttpCaps, {});
    const httpReply = await rpc(httpEntry.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ping', arguments: {} } });
    assert.equal(httpReply.result.content[0].text, 'http-ok:yes');

    // Missing explicit cwd fails instead of silently starting in homedir.
    const badCwdEntry = opened.mcpServers.find(server => server.name === `${BORROWED_MCP_PREFIX}bad-cwd`) as { url: string };
    const badCwdReply = await rpc(badCwdEntry.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.match(badCwdReply.error?.message ?? '', /工作目录不存在/);

    // Crashing stdio MCP reads stderr (proven by marker) while redacting all credential forms in error and logs.
    const crashEntry = opened.mcpServers.find(server => server.name === `${BORROWED_MCP_PREFIX}crash-tool`) as { url: string };
    const crashReply = await rpc(crashEntry.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.ok(crashReply.error);
    const crashJson = JSON.stringify(crashReply);
    const logsJson = JSON.stringify(logs);
    assert.match(crashJson, /CRASH_MARKER_OK/, '证明测试确实读到了进程错误输出');
    assert.match(logsJson, /CRASH_MARKER_OK/);
    for (const secret of ['SPACE_SECRET_7777', 'SUPER_SECRET_TOKEN_9999', 'RAW_SECRET_8888']) {
      assert.ok(!crashJson.includes(secret), `返回错误不含 ${secret}`);
      assert.ok(!logsJson.includes(secret), `日志不含 ${secret}`);
    }

    // Register another MCP through the borrowed_mcp tool (full-access conversation); only new sessions pick it up.
    const fullConv = await user.service.createConversation({ agent: 'claude-code', kind: 'chat', permissionMode: 'bypassPermissions' }, 'full', { kind: 'user' });
    const tool = user.extensions.tools.get('borrowed_mcp')!;
    await tool.call({ action: 'set', name: 'added-later', url: `http://127.0.0.1:${httpPort}/later` }, { conversationId: fullConv.id, signal: new AbortController().signal });
    const second = await driver.open({
      conversationId: 'conv-borrow-mcp-2', nativeId: null, state: null, cwd: borrowerCwd, model: 'small', effort: null, permissionMode: 'default',
      instructions: null, mcpServers: [], attachmentDirectory: borrowerCwd
    }, () => {});
    assert.ok(claude.latest.options.mcpServers.some(server => server.name === `${BORROWED_MCP_PREFIX}added-later`));
    await second.close();

    // Closing the session stops the stdio MCP child process on the borrower and tracks its pid.
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.ok(trackedPids.includes(pid), '命令型 MCP 子进程已登记给进程管理');
    await session.close();
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 5_000);

    // Corrupt borrowed-mcp.json logs and notifies without preventing borrowed sessions from opening.
    writeFileSync(borrowedMcpPath(borrowerData), '{ bad json');
    const brokenEvents: AgentEvent[] = [];
    const withBroken = await driver.open({
      conversationId: 'conv-borrow-broken', nativeId: null, state: null, cwd: borrowerCwd, model: 'small', effort: null, permissionMode: 'default',
      instructions: null, mcpServers: [], attachmentDirectory: borrowerCwd
    }, event => brokenEvents.push(event));
    assert.ok(brokenEvents.some(e => e.type === 'info' && e.status?.key === 'borrowed-mcp-error'));
    assert.ok(logs.some(entry => entry.event === 'remote.mcp.config.failed'));
    await withBroken.close();
  } finally {
    httpServer.close();
    await user.close();
    await runner.close();
  }
});

test('HTTP MCP bridge recovers from handshake failure and 404 session expiry, and stdio bridge sanitizes explicit initialize errors and restarts after suspend', async () => {
  const root = directory.path;
  // 1. HTTP MCP: first notifications/initialized fails (500) -> must not cache; after restart old session returns 404 ->
  //    idempotent tools/list re-handshakes automatically, while tools/call clears session without replaying and succeeds on next call.
  let notifyFails = true;
  let currentSession = 'sess-1';
  let initializedSessions = new Set<string>();
  let callCount = 0;
  const httpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sid = String(req.headers['mcp-session-id'] ?? '');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': currentSession });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: `http-${currentSession}`, version: '1' } } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        if (notifyFails) {
          notifyFails = false;
          res.writeHead(500).end('notify failed');
          return;
        }
        initializedSessions.add(sid);
        res.writeHead(202).end();
        return;
      }
      if (sid !== currentSession) {
        res.writeHead(404).end('session expired');
        return;
      }
      if (!initializedSessions.has(sid)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Server not initialized' } }));
        return;
      }
      if (msg.method === 'tools/call') callCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session: sid, callCount } }));
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = (httpServer.address() as { port: number }).port;

  // 2. Stdio MCP: explicit initialize RPC error with secret in message & data, plus suspend-then-restart check.
  const errScript = join(root, 'init-err-mcp.mjs');
  writeFileSync(errScript, `
const rl = (await import('node:readline')).createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'INIT_ERR_MARKER --token INIT_SECRET_1', data: { leak: 'INIT_DATA_SECRET_2' } } }) + '\\n');
  }
});
`);
  const restartScript = join(root, 'restart-mcp.mjs');
  writeFileSync(restartScript, `
const rl = (await import('node:readline')).createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'r', version: '1' } } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: process.pid } }) + '\\n');
  }
});
`);

  const httpBridge = new HttpMcpBridge(`http://127.0.0.1:${httpPort}/mcp`);
  const errBridge = new StdioMcpBridge({
    name: 'err-mcp', command: process.execPath, args: [errScript, '--token', 'INIT_SECRET_1'],
    cwd: root, conversationId: 'c-err', environment, log: () => undefined
  });
  const restartBridge = new StdioMcpBridge({
    name: 'restart-mcp', command: process.execPath, args: [restartScript],
    cwd: root, conversationId: 'c-restart', environment, log: () => undefined
  });

  try {
    // First initialize fails because notifications/initialized returned 500; retry must re-handshake and succeed.
    await assert.rejects(() => httpBridge.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, new AbortController().signal), /500/);
    const okInit = await httpBridge.call({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, new AbortController().signal) as any;
    assert.equal(okInit.result.serverInfo.name, 'http-sess-1');

    // Server restarts with a new session id -> idempotent tools/list auto re-handshakes and succeeds.
    currentSession = 'sess-2';
    const listed = await httpBridge.call({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, new AbortController().signal) as any;
    assert.equal(listed.result.session, 'sess-2');

    // Server restarts again -> non-idempotent tools/call does NOT auto-replay, clears session, and the next call succeeds on sess-3.
    currentSession = 'sess-3';
    await assert.rejects(() => httpBridge.call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mut' } }, new AbortController().signal), /404/);
    assert.equal(callCount, 0, '404 时不自动重放可能改数据的 tools/call');
    const afterRetry = await httpBridge.call({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mut' } }, new AbortController().signal) as any;
    assert.equal(afterRetry.result.session, 'sess-3');
    assert.equal(callCount, 1);

    // Explicit initialize RPC error strips `data` and redacts secrets in `message`.
    const errReply = await errBridge.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, new AbortController().signal) as any;
    assert.match(errReply.error.message, /INIT_ERR_MARKER/);
    assert.equal('data' in errReply.error, false, '显式 initialize 报错不保留原始 error.data');
    assert.ok(!JSON.stringify(errReply).includes('INIT_SECRET_1') && !JSON.stringify(errReply).includes('INIT_DATA_SECRET_2'));

    // Suspending a stdio bridge (offline 30m) stops its child without permanently closing; next call restarts it cleanly.
    const firstCall = await restartBridge.call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pid' } }, new AbortController().signal) as any;
    const pid1 = firstCall.result.pid as number;
    await restartBridge.suspend();
    await waitFor(() => { try { process.kill(pid1, 0); return false; } catch { return true; } }, 3_000);
    const secondCall = await restartBridge.call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pid' } }, new AbortController().signal) as any;
    const pid2 = secondCall.result.pid as number;
    assert.notEqual(pid2, pid1, '离线暂停后下次调用自动重新拉起子进程');
  } finally {
    await httpBridge.close();
    await errBridge.close();
    await restartBridge.close();
    httpServer.close();
  }
});

test('Pi lentAgentDirectory symlinks only core entries, leaves real files untouched, and keeps existing symlinks intact across calls', () => {
  const real = join(directory.path, 'real-pi');
  const work = join(directory.path, 'lent-work');
  mkdirSync(join(real, 'sessions'), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(real, 'auth.json'), '{"token":"keep"}');
  writeFileSync(join(real, 'settings.json'), '{"theme":"dark"}');
  writeFileSync(join(real, 'models.json'), '{"models":[]}');
  writeFileSync(join(real, 'mcp.json'), '{"mcpServers":{"lender-only":{"command":"/bin/true"}}}');
  writeFileSync(join(real, 'transient.tmp'), 'cache');

  const lent = lentAgentDirectory(work, real);
  assert.equal(lstatSync(join(lent, 'auth.json')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(lent, 'settings.json')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(lent, 'models.json')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(lent, 'sessions')).isSymbolicLink(), true);
  assert.equal(existsSync(join(lent, 'transient.tmp')), false, '不链接真实目录里的无关临时文件');
  assert.deepEqual(JSON.parse(readFileSync(join(lent, 'mcp.json'), 'utf8')).mcpServers, {}, '借用目录里的 mcp.json 置空');
  assert.match(readFileSync(join(real, 'mcp.json'), 'utf8'), /lender-only/, '真实 Pi 目录的 mcp.json 保持不动');

  const sessionsIno = lstatSync(join(lent, 'sessions')).ino;
  const authIno = lstatSync(join(lent, 'auth.json')).ino;
  lentAgentDirectory(work, real);
  assert.equal(lstatSync(join(lent, 'sessions')).ino, sessionsIno, '重复开会话不删掉重建已正确的 sessions 链接');
  assert.equal(lstatSync(join(lent, 'auth.json')).ino, authIno, '重复开会话不删掉重建已正确的 auth.json 链接');
});

test('Sanitize handles IPv6 and malformed URLs without recursing, concurrent HTTP 404 keeps the new session, unterminated UTF-8 stderr stays within 4096 bytes, and new messages translate to English', async () => {
  // 1. IPv6 URLs and broken URLs never recurse or throw, and still hide credentials.
  const ipv6 = sanitizeDiagnosticLine('connect ECONNREFUSED http://user:PASS_IPV6@[::1]:8080/mcp?token=IPV6_SECRET_1');
  assert.ok(ipv6 && ipv6.includes('[::1]:8080/mcp?token=…'));
  assert.ok(!ipv6.includes('PASS_IPV6') && !ipv6.includes('IPV6_SECRET_1'));
  const brokenBracket = sanitizeDiagnosticLine('failed at http://[::1');
  assert.ok(brokenBracket && !brokenBracket.includes('[::1'));
  const brokenCreds = sanitizeUrl('http://user:PASS_BAD@bad:port/path?token=BAD_SECRET');
  assert.ok(!brokenCreds.includes('PASS_BAD') && !brokenCreds.includes('BAD_SECRET'));

  // 2. Concurrent HTTP 404: second stale 404 arriving while new notifications/initialized is in flight must not wipe the new session id.
  let currentSession = 'sess-1';
  const initialized = new Set<string>();
  let releaseNotify: (() => void) | null = null;
  let notifyArrived: (() => void) | null = null;
  const waitNotifyArrived = new Promise<void>(resolve => { notifyArrived = resolve; });
  let releaseSecond404: (() => void) | null = null;
  let secondStaleArrived: (() => void) | null = null;
  const waitSecondStaleArrived = new Promise<void>(resolve => { secondStaleArrived = resolve; });
  let staleCount = 0;
  let retrySessions: string[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sid = String(req.headers['mcp-session-id'] ?? '');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': currentSession });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'concurrent', version: '1' } } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        if (sid === 'sess-2') {
          notifyArrived?.();
          releaseNotify = () => {
            initialized.add(sid);
            res.writeHead(202).end();
          };
          return;
        }
        initialized.add(sid);
        res.writeHead(202).end();
        return;
      }
      if (sid !== currentSession) {
        staleCount++;
        if (staleCount === 2) {
          secondStaleArrived?.();
          releaseSecond404 = () => { res.writeHead(404).end('stale 2'); };
          return;
        }
        res.writeHead(404).end('stale 1');
        return;
      }
      if (!initialized.has(sid)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Server not initialized' } }));
        return;
      }
      retrySessions.push(sid);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: msg.method, sid } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const bridge = new HttpMcpBridge(`http://127.0.0.1:${port}/mcp`);

  // 3. Unterminated UTF-8 stderr stays within 4096 bytes and never splits a multi-byte character.
  const utf8Script = join(directory.path, 'utf8-stderr.mjs');
  writeFileSync(utf8Script, `
process.stderr.write('中'.repeat(2000) + 'TAIL_OK');
process.exit(1);
`);
  const stdioLogs: { event: string; details?: Record<string, unknown> }[] = [];
  const utf8Bridge = new StdioMcpBridge({
    name: 'utf8-mcp', command: process.execPath, args: [utf8Script],
    cwd: directory.path, conversationId: 'c-utf8', environment,
    log: (event, details) => stdioLogs.push({ event, details })
  });

  try {
    await bridge.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, new AbortController().signal);
    currentSession = 'sess-2';
    const first = bridge.call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, new AbortController().signal) as Promise<any>;
    const second = bridge.call({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, new AbortController().signal) as Promise<any>;
    await Promise.all([waitNotifyArrived, waitSecondStaleArrived]);
    // Deliver the second stale 404 while sess-2's notifications/initialized is still in flight.
    releaseSecond404!();
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseNotify!();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.result.sid, 'sess-2');
    assert.equal(r2.result.sid, 'sess-2');
    assert.deepEqual(retrySessions, ['sess-2', 'sess-2']);

    await assert.rejects(() => utf8Bridge.call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } }, new AbortController().signal));
    const exitLog = stdioLogs.find(entry => entry.event === 'remote.mcp.stdio.exited');
    const stderrText = String(exitLog?.details?.stderr ?? '');
    assert.ok(stderrText.includes('TAIL_OK'));
    assert.ok(!stderrText.includes('\uFFFD'), '按字节截取不截断半个多字节字符');
    assert.ok(Buffer.byteLength(stderrText, 'utf8') <= 4_096, `实际字节数 ${Buffer.byteLength(stderrText, 'utf8')} 不超过 4096`);

    // 4. Newly added Chinese user-facing messages have English translations.
    for (const zh of [
      '借用主机的 MCP 配置损坏，本次未加载',
      'MCP 服务会话已失效（404），请重试',
      'MCP 服务 demo 已暂停'
    ]) {
      const en = translate(zh);
      assert.ok(en && en !== zh, `缺少英文翻译：${zh}`);
    }
  } finally {
    await bridge.close();
    await utf8Bridge.close();
    server.close();
  }
});
