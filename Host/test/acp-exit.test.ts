import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { openCodeFlavor } from '../src/agents/acp/opencode.ts';
import type { AcpFlavor } from '../src/agents/acp/flavor.ts';
import type { Host } from '../src/app.ts';
import { translate } from '../src/contracts/language.ts';
import { checkFolderAccess } from '../src/core/folder-access.ts';
import { FakeDriver, PROGRAMS_MS, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// An agent that could not start, or ended mid-turn, showed only "ACP connection closed" (a friend's
// OpenCode, 2026-12-13): the conversation says why, with none of the user's configuration in it.

let directory: ReturnType<typeof temporaryDirectory>;
const hosts: Host[] = [];
beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  directory.remove();
});

/// An agent that says `stderr` and ends: as it starts, once it has a prompt, or as it is told to stop.
async function failing(stderr: string, { when = 'start', code = 1, flavor = openCodeFlavor }: { when?: 'start' | 'prompt' | 'cancel'; code?: number; flavor?: AcpFlavor } = {}) {
  const path = join(directory.path, `agent-${hosts.length}.mjs`);
  writeFileSync(path, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const said = ${JSON.stringify(stderr)};
const end = () => said ? process.stderr.write(said, () => process.exit(${code})) : process.exit(${code});
if (${when === 'start'}) end();
else createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const answer = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  if (method === 'initialize') answer({ protocolVersion: 1, agentInfo: { name: 'x', version: '9.8.7' }, agentCapabilities: {} });
  else if (method === 'session/new') answer({ sessionId: 's' });
  else if (method === 'session/' + ${JSON.stringify(when)}) end();
  else if (method !== 'session/prompt' && id !== undefined) answer({});
});
`);
  chmodSync(path, 0o755);
  const logged: string[] = [];
  const driver = new AcpDriver({ id: 'opencode', name: 'OpenCode', command: path, args: [], env: {}, flavor },
    { environment: async () => process.env, hostVersion: 'test', log: (_event, data) => logged.push(JSON.stringify(data)) });
  const host = await testHost(join(directory.path, `host-${hosts.length}`), [driver]);
  hosts.push(host);
  return { host, logged };
}

async function turnOf(host: Host, agent = 'opencode', create = {}) {
  await host.service.send({ requestId: 'one', from: { kind: 'user' }, text: '测试', create: { agent, kind: 'chat', ...create } }).catch(() => undefined);
  const conversation = host.store.conversations()[0]!;
  const ended = () => waitFor(() => { const turn = host.store.latestTurn(conversation.id); return turn && !['running', 'queued'].includes(turn.status) && turn; }, PROGRAMS_MS);
  return { conversation, ended };
}

// What OpenCode 1.19.6 wrote for a configuration with a comma missing, folders shortened.
const BROKEN = '\u001b[91m\u001b[1mError: \u001b[0mConfig file at /c/opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{\n  "provider": {"x": {"options": {"apiKey": "PRIVATE-abc" "b": 1}}}\n}\n\n--- Errors ---\nCommaExpected at line 3, column 57\n   Line 3:   "provider": {"x": {"options": {"apiKey": "PRIVATE-abc" "b": 1}}}\n                                                                  ^\n--- End ---\n';
const WRONG = '\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /c/opencode.json\n↳ Expected string | undefined, got {"k": "PRIVATE abc"} model\n';

test('an agent that ends as it starts: the conversation says why, and neither it nor the log has the configuration it printed', async () => {
  for (const [stderr, expected, english] of [
    [BROKEN, 'OpenCode 已退出：配置文件 /c/opencode.json 的格式不对，在第 3 行第 57 列附近', 'OpenCode quit: the configuration file /c/opencode.json isn’t valid JSON, near line 3, column 57'],
    [WRONG, 'OpenCode 已退出：配置文件 /c/opencode.json 写错了，model 应该是文字', 'OpenCode quit: the configuration file /c/opencode.json has a mistake, model should be text'],
    ['\u001b[31mboom\u001b[0m with api_key=PRIVATE-abc', 'OpenCode 已退出：boom with api_key=…', 'OpenCode quit: boom with api_key=…']
  ] as const) {
    const { host, logged } = await failing(stderr);
    const turn = await (await turnOf(host)).ended();
    assert.equal(turn.status, 'failed');
    assert.equal(turn.failure?.message, expected);
    assert.equal(translate(expected), english);
    assert.ok(logged.some(line => line.includes('opencode')), '日志里有它说的话');
    assert.ok(!logged.join().includes('PRIVATE'), '日志里没有配置的内容');
  }
});

test('an agent that ends during a turn: why, or its version and exit code when it says nothing; stopped by the user it is no failure', async () => {
  const spoken = await failing('Error: lost it\n    at run (/x.js:1:2)\n', { when: 'prompt', flavor: {} });
  const turn = await (await turnOf(spoken.host)).ended();
  assert.deepEqual([turn.status, turn.failure?.class, turn.failure?.message], ['failed', 'transport', 'OpenCode 已退出：lost it']);

  const silent = await failing('', { when: 'prompt', code: 3 });
  assert.equal((await (await turnOf(silent.host)).ended()).failure?.message, 'OpenCode 9.8.7 没有说明原因就退出了（退出码 3）');

  const asked = await failing('Error: stopped\n', { when: 'cancel' });
  const stopped = await turnOf(asked.host);
  await asked.host.service.interrupt(stopped.conversation.id, { kind: 'user' });
  const ended = await stopped.ended();
  assert.deepEqual([ended.status, ended.failure], ['interrupted', null]);
});

// The friend's actual cause: macOS kept OrZen Host out of ~/Documents, where chats have their folders.
test('a conversation whose folder the Host may not read says so before any agent starts, and goes on once it may', async () => {
  const folder = join(directory.path, 'closed');
  mkdirSync(folder);
  const driver = new FakeDriver();
  const host = await testHost(join(directory.path, 'host'), [driver]);
  hosts.push(host);
  chmodSync(folder, 0o000);
  try {
    const { conversation, ended } = await turnOf(host, driver.id, { kind: 'project', cwd: folder });
    assert.match((await ended()).failure?.message ?? '', /^OrZen Host 没有权限读取这个对话的文件夹：/);
    assert.equal(driver.sessions.length, 0);
    chmodSync(folder, 0o755);
    await host.service.send({ requestId: 'two', from: { kind: 'user' }, text: '再来', conversationId: conversation.id });
    assert.equal(driver.sessions.length, 1);
  } finally {
    chmodSync(folder, 0o755);
  }
});

const refuses = async () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); };

test('a folder macOS protects: refused, it names the app and the settings page; unanswered, the question on the screen, asked once', async () => {
  const home = '/Users/me';
  const app = { replaced: async () => false };
  const check = (open: (path: string) => Promise<void>, carried: typeof app | null = app) =>
    checkFolderAccess(join(home, 'Documents', 'OrZen Chats', 'x'), { home, platform: 'darwin', open, answerMs: 20, app: carried });
  await assert.rejects(check(refuses), /^Error: OrZen 没有权限读取“文稿”文件夹。.*文件与文件夹 里允许 OrZen，按 README 里的命令重新启动主机/);
  await assert.rejects(check(refuses, null), /^Error: OrZen Host 没有权限.*里允许 OrZen Host，/, '从源码目录装的，系统里的名字是 OrZen Host');
  await assert.rejects(check(refuses, { replaced: async () => true }), /OrZen 刚更新，.*自动重新启动/);
  let asked = 0;
  let answer = () => {};
  const waiting = () => { asked += 1; return new Promise<void>(resolve => { answer = resolve; }); };
  await assert.rejects(check(waiting), /正在询问/);
  await assert.rejects(check(waiting), /正在询问/);
  assert.equal(asked, 1);
  answer();
  await new Promise(resolve => setImmediate(resolve));
  await check(async () => undefined);
});

// 0.1.13 read ~/Documents itself first, and kept conversations out of folders OrZen had made there,
// which macOS lets it read all the same.
test('a folder macOS lets the Host read is used, though the protected one it is in is refused', async () => {
  const home = '/Users/me';
  const own = join(home, 'Documents', 'OrZen Chats', 'x');
  await checkFolderAccess(own, { home, platform: 'darwin', open: path => (path === own ? Promise.resolve() : refuses()) });
});
