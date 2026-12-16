import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { machineToolDecision } from '../src/agents/claude/remote.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { ClaudeChoice, THIS_MACHINE } from '../src/agents/remote/claude-choice.ts';
import { MachineTools } from '../src/agents/remote/tools.ts';
import { classifyTool } from '../src/agents/tools.ts';
import type { AgentEvent } from '../src/contracts/agents.ts';
import { Channel } from '../src/contracts/remote-channel.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { connect, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => directory.remove());

const environment = async () => ({ ...process.env, SHELL: '/bin/sh' });
/// A Host that runs its Claude Code, `claude`, for other machines, and one named HK that uses it.
const runnerHost = async (claude: FakeDriver) => startHost({
  config: await machineConfig(join(directory.path, 'runner'), 'Mac'), agents: [claude], remote: { runs: claude }, log: () => undefined, version: packageVersion()
});
const userHost = async (driver: RemoteDriver) => startHost({
  config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [driver], remote: { uses: driver }, log: () => undefined, version: packageVersion()
});
const call = (tools: MachineTools, name: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
  tools.handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }, signal) as Promise<{ result: { content: { text: string }[]; isError?: boolean } }>;
const text = (reply: { result: { content: { text: string }[] } }) => reply.result.content[0]!.text;

/// Two channels over a pair of real sockets, which can be cut.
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
    // As the hellos carry it: how much each has of the other, and of which numbering.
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
  // a was told b restarted (another Host had b's identity for a while), b was not: a numbers
  // from 1 again, below what b has already counted of it.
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
  assert.equal(machineToolDecision('mcp__machine__Read', 'default'), 'allow');
  assert.equal(machineToolDecision('mcp__machine__Bash', 'default'), null, '问用户');
  assert.equal(machineToolDecision('mcp__machine__Edit', 'acceptEdits'), 'allow');
  assert.equal(machineToolDecision('mcp__machine__Bash', 'acceptEdits'), null);
  assert.equal(machineToolDecision('mcp__machine__Write', 'plan'), 'deny');
  assert.equal(machineToolDecision('mcp__machine__Grep', 'plan'), 'allow');
  assert.equal(machineToolDecision('Bash', 'default'), null, '只管这台主机的工具');
});

test('another machine\'s Host runs a session here: its folder here, its events and requests there, and a restart ends it', async () => {
  const claude = new FakeDriver('claude-code');
  const runner = await runnerHost(claude);
  const driver = new RemoteDriver({ runner: 'mac', environment, log: () => {} });
  const user = await userHost(driver);
  enrollMachines([runner, user]);
  const events: AgentEvent[] = [];
  const cwd = realpathSync(directory.path);
  // Works before anything asked for its status.
  const session = await driver.open({
    conversationId: 'c1', nativeId: null, state: null, cwd, model: 'small', effort: null, permissionMode: 'default',
    instructions: '额外说明', mcpServers: [{ type: 'http', name: 'orzen', url: 'http://127.0.0.1:1/x' }, { type: 'stdio', name: 'local', command: 'x', args: [] }],
    attachmentDirectory: cwd, history: [{ type: 'user', text: '之前的' }]
  }, event => events.push(event));
  const opened = claude.latest.options;
  assert.equal(opened.remote, true);
  assert.notEqual(opened.cwd, cwd, '记录按这边的文件夹');
  assert.match(opened.cwd, /remote-workspaces\/HK\//);
  assert.match(opened.instructions!, new RegExp(`working directory there is ${cwd}`));
  assert.match(opened.instructions!, /额外说明/);
  assert.deepEqual(opened.history, [{ type: 'user', text: '之前的' }]);
  assert.deepEqual(opened.mcpServers.map(server => server.name), ['machine', 'orzen'], '本地程序的 MCP 过不来，不传');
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

  // The bridge reaches this machine's tools with the address it was given.
  const bridge = opened.mcpServers[0]!;
  assert.equal(bridge.type, 'http');
  const listed = await fetch((bridge as { url: string }).url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.ok(((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.some(tool => tool.name === 'Bash'));
  assert.equal((await fetch(`http://127.0.0.1:${runner.port}/v2/remote-mcp/wrong/machine`, { method: 'POST', body: '{}' })).status, 404);

  // The Host that runs it restarted: what it ran there has ended here.
  const config = await machineConfig(join(directory.path, 'runner'), 'Mac', runner.port);
  await runner.close();
  const again = await startHost({ config, agents: [new FakeDriver('claude-code')], remote: { runs: new FakeDriver('claude-code') }, log: () => undefined, version: packageVersion() });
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

test('a machine that does not know the one with Claude Code yet says to add it in the Mac settings', async () => {
  const driver = new RemoteDriver({ runner: 'Mac', environment, log: () => {} });
  const user = await userHost(driver);
  const status = await driver.status();
  assert.equal(status.available, false);
  assert.match(status.reason!, /添加它/);
  await assert.rejects(driver.open({ conversationId: 'c', nativeId: null, state: null, cwd: directory.path, model: null, effort: null, permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: directory.path }, () => {}), /添加它/);
  await user.close();
});

test('a machine uses another machine\'s Claude Code or its own, as chosen: at once, and kept through a restart', async () => {
  const mac = new FakeDriver('claude-code');
  const runner = await runnerHost(mac);
  const config = await machineConfig(join(directory.path, 'user'), 'HK');
  // As on the servers: the install named the Mac, and this machine is not signed in to its own.
  const start = (here: FakeDriver) => {
    const choice = new ClaudeChoice(here, new RemoteDriver({ runner: 'Mac', environment, log: () => {} }), 'Mac');
    return startHost({ config, agents: [choice], remote: { runs: here, uses: choice }, log: () => undefined, version: packageVersion() });
  };
  const here = new FakeDriver('claude-code');
  let user = await start(here);
  enrollMachines([runner, user]);
  const say = (host: typeof user, text: string) => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'claude-code', kind: 'chat' }, text });
  const machineOption = async (host: typeof user) => {
    const client = await connect(host.port);
    const agents = (await client.call('agents.list')).agents as { id: string; options: { key: string; value: unknown; choices: { value: string; label: string }[] }[] }[];
    client.socket.close();
    return agents.find(agent => agent.id === 'claude-code')!.options.find(option => option.key === 'machine')!;
  };
  try {
    const shown = await machineOption(user);
    assert.equal(shown.value, runner.info.id, '没有选过时沿用安装时写的主机');
    assert.deepEqual(shown.choices.map(choice => choice.label), ['这台主机', 'Mac']);
    await say(user, '第一条');
    assert.equal(mac.sessions.length, 1, '走 Mac 的 Claude Code');
    assert.equal(here.sessions.length, 0);

    const client = await connect(user.port);
    await client.call('agents.configure', { agent: 'claude-code', values: { machine: THIS_MACHINE } });
    client.socket.close();
    await say(user, '第二条');
    assert.equal(here.sessions.length, 1, '改了马上生效');
    assert.equal(mac.sessions.length, 1);

    await user.close();
    const again = new FakeDriver('claude-code');
    user = await start(again);
    assert.equal((await machineOption(user)).value, THIS_MACHINE, '选过的重启后还在');
    await say(user, '第三条');
    assert.equal(again.sessions.length, 1);
  } finally {
    await user.close();
    await runner.close();
  }
});

test('a remote Claude Code that titles its own sessions keeps that capability so titles does not call generate a second time', async () => {
  const mac = new FakeDriver('claude-code');
  Object.assign(mac.capabilities, { titles: true });
  let generated = 0;
  mac.generate = async () => { generated += 1; return '额外标题'; };
  const runner = await runnerHost(mac);
  const driver = new RemoteDriver({ runner: 'mac', environment, log: () => {} });
  const user = await startHost({
    config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [driver], extensions: [titles()], remote: { uses: driver }, log: () => undefined, version: packageVersion()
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
