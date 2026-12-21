import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { startHost, type Host } from '../src/app.ts';
import { claudeNativeConfig } from '../src/agents/claude/config.ts';
import type { NativeConfig, NativeServer } from '../src/contracts/agents.ts';
import { BORROWED_AGENT_ID, BORROWED_AGENT_NAME, borrowedMcpPath, borrowedSkillsPath } from '../src/contracts/borrowed-config.ts';
import type { Log } from '../src/contracts/extensions.ts';
import { clearUcuCache, inMachineHost, ucuProgram, withWslEnv } from '../src/contracts/ucu.ts';
import { harnessConfig } from '../src/extensions/harness-config/index.ts';
import { install, receive } from '../src/extensions/harness-config/skills.ts';
import { replaceFolder } from '../src/extensions/shared/files.ts';
import { packageVersion } from '../src/server/version.ts';
import { FakeDriver, temporaryDirectory, testConfig, testHost } from './helpers.ts';

interface Listed {
  kind: string; name: string; agent: string; hash: string; origin: string; detail: string; broken?: boolean; disabled?: boolean; plugin?: string;
}

let directory: ReturnType<typeof temporaryDirectory>;
const hosts: Host[] = [];

function fakeConfig(own: string, shared?: string, plugins: { folder: string; plugin: string }[] = []): NativeConfig & { kept: Record<string, NativeServer> } {
  const kept: Record<string, NativeServer> = {};
  return {
    kept,
    servers: async () => kept,
    setServer: async (name, server) => { kept[name] = server; },
    removeServer: async name => { delete kept[name]; },
    skillFolders: async () => ({ own, ...(shared ? { shared } : {}) }),
    pluginSkills: async () => plugins
  };
}

/// `skills` stands for the Host's own: none unless a test gives some.
async function machine(
  name: string,
  configs: Record<string, NativeConfig>,
  skills = path('no-skills'),
  extra: { ucu?: (fresh?: boolean) => string | null | Promise<string | null>; log?: Log } = {}
) {
  const drivers = Object.entries(configs).map(([id, config]) => {
    const driver = new FakeDriver(id);
    driver.nativeConfig = config;
    return driver;
  });
  const extensions = [harnessConfig({ skills, ...(extra.ucu ? { ucu: extra.ucu } : {}) })];
  const host = extra.log
    ? await startHost({ config: testConfig(join(directory.path, name)), agents: drivers, extensions, log: extra.log, version: packageVersion() })
    : await testHost(join(directory.path, name), drivers, extensions);
  hosts.push(host);
  const call = async (method: string, params: Record<string, unknown> = {}) =>
    await host.extensions.methods.get(`harness-config.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;
  return Object.assign(call, { host });
}

function skill(folder: string, name: string, text = '内容') {
  mkdirSync(join(folder, name, 'scripts'), { recursive: true });
  writeFileSync(join(folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "说明"\n---\n${text}`);
  writeFileSync(join(folder, name, 'scripts', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(folder, name, '.DS_Store'), String(Math.random()));
}

async function copySkill(from: (method: string, params?: Record<string, unknown>) => Promise<any>, fromAgent: string, to: typeof from, toAgent: string, name: string) {
  let cursor: unknown = null;
  let messages = 0;
  do {
    const { value } = await from('read', { kind: 'skill', agent: fromAgent, name, cursor });
    await to('write', { kind: 'skill', agent: toAgent, name, value: { upload: 'copy', chunks: value.chunks, done: value.next === null } });
    cursor = value.next;
    messages += 1;
  } while (cursor);
  return messages;
}

beforeEach(() => { directory = temporaryDirectory(); });

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  directory.remove();
});

const path = (...parts: string[]) => join(directory.path, ...parts);

test('the same server under different agents counts as the same, and travels with the home folder as ~ that each machine writes as its own', async () => {
  const claude = fakeConfig(path('a', 'claude'));
  const codex = fakeConfig(path('b', 'codex'));
  const home = homedir();
  claude.kept.tool = { command: `${home}/.local/bin/tool`, args: ['mcp', `--dir=${home}/x`], env: { TOKEN: 'secret' } };
  const a = await machine('a', { claude });
  const b = await machine('b', { codex });

  const { value } = await a('read', { kind: 'mcp', agent: 'claude', name: 'tool' });
  assert.equal(value.command, '~/.local/bin/tool');
  assert.deepEqual(value.args, ['mcp', '--dir=~/x']);
  await b('write', { kind: 'mcp', agent: 'codex', name: 'tool', value });
  assert.deepEqual(codex.kept.tool, { command: `${home}/.local/bin/tool`, args: ['mcp', `--dir=${home}/x`], env: { TOKEN: 'secret' } });

  const first = (await a('list')).items.find((item: Listed) => item.name === 'tool');
  const second = (await b('list')).items.find((item: Listed) => item.name === 'tool');
  assert.equal(first.hash, second.hash);
  assert.equal(first.detail, '~/.local/bin/tool');
  assert.ok(!JSON.stringify(first).includes('secret'), '列表里没有密钥');

  codex.kept.tool = { ...codex.kept.tool, toolTimeoutSeconds: 600 };
  assert.equal((await b('list')).items[0].hash, first.hash, '超时不算不同');
  codex.kept.tool = { ...codex.kept.tool, env: { TOKEN: 'other' } };
  assert.notEqual((await b('list')).items[0].hash, first.hash);

  await b('remove', { kind: 'mcp', agent: 'codex', name: 'tool' });
  assert.deepEqual(codex.kept, {});
  await assert.rejects(b('write', { kind: 'mcp', agent: 'codex', name: 'bad.name', value }), /服务名/);
  await assert.rejects(b('write', { kind: 'mcp', agent: 'codex', name: 'orzen', value }), /orzen/);
});

test('a skill copies whole between machines, large files across several messages, and replaces what was there', async () => {
  skill(path('a', 'claude'), 'big');
  writeFileSync(path('a', 'claude', 'big', 'data.bin'), Buffer.alloc(9 * 1024 * 1024, 7));
  const a = await machine('a', { claude: fakeConfig(path('a', 'claude')) });
  const b = await machine('b', { codex: fakeConfig(path('b', 'codex')) });
  skill(path('b', 'codex'), 'big', '旧内容');
  const before = (await b('list')).items[0].hash;

  assert.equal(await copySkill(a, 'claude', b, 'codex', 'big'), 3);
  const [source] = (await a('list')).items;
  const [copy] = (await b('list')).items;
  assert.notEqual(before, source.hash);
  assert.equal(copy.hash, source.hash);
  assert.equal(copy.size, source.size);
  assert.equal(copy.description, '说明');
  assert.equal(statSync(path('b', 'codex', 'big', 'data.bin')).size, 9 * 1024 * 1024);
  assert.equal(statSync(path('b', 'codex', 'big', 'scripts', 'run.sh')).mode & 0o111, 0o111, '脚本还能运行');
  assert.ok(!existsSync(path('b', 'codex', 'big', '.DS_Store')));
  assert.ok(!existsSync(path('b', '.orzen-incoming-copy')));
  await assert.rejects(b('write', { kind: 'skill', agent: 'codex', name: 'x', value: { upload: 'u', chunks: [{ path: '../../escaped', mode: 420, offset: 0, data: '' }] } }), /路径不对/);
  await assert.rejects(b('write', { kind: 'skill', agent: 'codex', name: 'x', value: { upload: 'v', chunks: [{ path: 'a.txt', mode: 420, offset: 0, data: '' }], done: true } }), /SKILL\.md/);
});

test('a skill\'s parts land where they belong in whatever order they come, and one replacing it keeps the old until it is in', async () => {
  const place = path('place');
  const part = (offset: number, text: string) => ({ path: 'SKILL.md', mode: 0o644, offset, data: Buffer.from(text).toString('base64') });
  const incoming = await receive(place, 'parts', [part(5, ' world'), part(0, 'hello')]);
  assert.equal(readFileSync(join(incoming, 'SKILL.md'), 'utf8'), 'hello world');
  await assert.rejects(receive(place, 'bad', [part(-1, 'x')]), /位置不对/);
  await install(incoming, path('skills'), 'kept');
  assert.equal(readFileSync(path('skills', 'kept', 'SKILL.md'), 'utf8'), 'hello world');
  // A new copy that cannot be moved in leaves the old one where it was.
  await assert.rejects(replaceFolder(path('nothing-here'), path('skills', 'kept')));
  assert.equal(readFileSync(path('skills', 'kept', 'SKILL.md'), 'utf8'), 'hello world');
});

test('a link whose folder is gone shows as broken and goes without touching anything else; a working link is followed', async () => {
  mkdirSync(path('claude'), { recursive: true });
  skill(path('real'), 'linked');
  symlinkSync(path('real', 'linked'), path('claude', 'linked'));
  symlinkSync(path('gone'), path('claude', 'lost'));
  mkdirSync(path('claude', 'not-a-skill'));
  const call = await machine('a', { claude: fakeConfig(path('claude')) });
  const items = (await call('list')).items as Listed[];
  assert.deepEqual(items.map(item => `${item.name}:${item.broken ?? false}`), ['linked:false', 'lost:true']);

  await call('remove', { kind: 'skill', agent: 'claude', name: 'lost' });
  await call('remove', { kind: 'skill', agent: 'claude', name: 'linked' });
  assert.throws(() => lstatSync(path('claude', 'linked')));
  assert.ok(existsSync(path('real', 'linked', 'SKILL.md')), '链接指向的内容还在');
});

test('a skill comes from a git repository: its only one, a named one, or a clear question', async () => {
  const repository = path('repository');
  skill(join(repository, 'skills'), 'one');
  skill(join(repository, 'skills'), 'two');
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'x');
  const served = path('served');
  execFileSync('git', ['clone', '-q', '--bare', repository, join(served, 'skills.git')]);
  const server = createServer((request, response) => {
    const address = new URL(request.url!, 'http://x');
    const backend = spawn('git', ['http-backend'], { env: {
      ...process.env, GIT_PROJECT_ROOT: served, GIT_HTTP_EXPORT_ALL: '1', REQUEST_METHOD: request.method!,
      PATH_INFO: address.pathname, QUERY_STRING: address.search.slice(1), CONTENT_TYPE: request.headers['content-type'] ?? ''
    } });
    request.pipe(backend.stdin);
    const output: Buffer[] = [];
    backend.stdout.on('data', chunk => output.push(chunk));
    backend.on('close', () => {
      const all = Buffer.concat(output);
      const end = all.indexOf('\r\n\r\n');
      const headers = all.subarray(0, end).toString().split('\r\n').map(line => line.split(/:\s*/, 2) as [string, string]);
      const status = Number(headers.find(([name]) => name === 'Status')?.[1]?.slice(0, 3) ?? 200);
      response.writeHead(status, Object.fromEntries(headers.filter(([name]) => name !== 'Status')));
      response.end(all.subarray(end + 4));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/skills.git`;
    const call = await machine('a', { claude: fakeConfig(path('claude')) });
    await assert.rejects(call('cloneSkill', { agent: 'claude', url: repository }), /克隆失败/);
    await assert.rejects(call('cloneSkill', { agent: 'claude', url: `file://${repository}` }), /克隆失败/);
    await assert.rejects(call('cloneSkill', { agent: 'claude', url }), /2 个 Skill：one、two/);
    await assert.rejects(call('cloneSkill', { agent: 'claude', url, path: 'nothing' }), /没有 SKILL\.md/);
    await assert.rejects(call('cloneSkill', { agent: 'claude', url: `http://127.0.0.1:${port}/missing.git` }), /克隆失败/);
    assert.deepEqual(await call('cloneSkill', { agent: 'claude', url, path: 'skills/two' }), { name: 'two' });
    const [item] = (await call('list')).items as Listed[];
    assert.equal(item!.name, 'two');
    assert.ok(!existsSync(path('claude', 'two', '.git')));
    assert.equal(statSync(path('claude', 'two', 'scripts', 'run.sh')).mode & 0o111, 0o111);
  } finally {
    server.close();
  }
});

test('a Claude Code server its command refuses stays as it was', async () => {
  const home = path('claude-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { ucu: { type: 'stdio', command: '/bin/ucu', args: [] } } }));
  const executable = path('claude');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('fs'); const file = process.env.CLAUDE_CONFIG_DIR + '/.claude.json';
const [, , , action, , , name, json] = process.argv; const whole = JSON.parse(fs.readFileSync(file, 'utf8'));
if (action === 'remove') delete whole.mcpServers[name];
else { const entry = JSON.parse(json); if (entry.command === '/bin/bad') { console.error('Invalid configuration'); process.exit(1); } whole.mcpServers[name] = entry; }
fs.writeFileSync(file, JSON.stringify(whole));
`);
  chmodSync(executable, 0o755);
  const config = claudeNativeConfig(async () => executable, async () => ({ ...process.env, CLAUDE_CONFIG_DIR: home }));
  await assert.rejects(config.setServer('ucu', { command: '/bin/bad', args: [] }), /Invalid configuration/);
  assert.equal((await config.servers()).ucu?.command, '/bin/ucu');
  await config.setServer('ucu', { command: '/bin/new', args: [] });
  assert.equal((await config.servers()).ucu?.command, '/bin/new');
});

// A skill of the user's own with the same name, never put in by the Host, was replaced whole at a
// start and its other files went with it. So was one the user made after removing the Host's (2026-12-16).
test('the Host\'s own skills go into every agent at each start, kept up to date, away where the user removed them, and never over one of the user\'s own', async () => {
  const bundled = path('host-skills');
  skill(bundled, 'project-icon', '第一版');
  const shared = path('a', 'agents');
  const claude = fakeConfig(path('a', 'claude'));
  const codex = fakeConfig(path('a', 'codex'), shared);
  const pi = fakeConfig(path('a', 'pi'), shared);
  skill(path('a', 'claude'), 'project-icon', '用户自己的');
  writeFileSync(path('a', 'claude', 'project-icon', 'notes.md'), '用户的文件');
  const text = (folder: string) => readFileSync(join(folder, 'project-icon', 'SKILL.md'), 'utf8');
  const start = async (configs: Record<string, NativeConfig>) => {
    await Promise.all(hosts.splice(0).map(host => host.close()));
    const call = await machine('a', configs, bundled);
    await call('list');
    return call;
  };

  let a = await start({ claude, codex, pi });
  assert.match(text(path('a', 'claude')), /用户自己的/, '从没装过的同名技能不替换');
  assert.ok(existsSync(path('a', 'claude', 'project-icon', 'notes.md')));
  assert.match(text(path('a', 'codex')), /第一版/);
  assert.match(text(path('a', 'pi')), /第一版/);

  await a('remove', { kind: 'skill', agent: 'codex', name: 'project-icon' });
  skill(bundled, 'project-icon', '第二版');
  const antigravity = fakeConfig(path('a', 'antigravity'), shared);
  a = await start({ claude, codex, pi, antigravity });
  assert.ok(!existsSync(path('a', 'codex', 'project-icon')), '用户删了的不再装回');
  assert.match(text(path('a', 'pi')), /第二版/, '装过的跟着 Host 更新');
  assert.match(text(path('a', 'antigravity')), /第二版/, '后来有的也装上');
  assert.match(text(path('a', 'claude')), /用户自己的/);

  skill(path('a', 'codex'), 'project-icon', '自己写的');
  execFileSync('rm', ['-rf', path('a', 'claude', 'project-icon')]);
  skill(bundled, 'project-icon', '第三版');
  a = await start({ claude, codex, pi, antigravity });
  assert.match(text(path('a', 'codex')), /自己写的/, '删了以后自己写的同名技能不替换');
  assert.match(text(path('a', 'claude')), /第三版/);

  execFileSync('rm', ['-rf', path('a', 'codex', 'project-icon')]);
  skill(path('a', 'codex'), 'project-icon', '第一版');
  a = await start({ claude, codex, pi, antigravity });
  assert.match(text(path('a', 'codex')), /第三版/);

  await a('remove', { kind: 'skill', agent: 'codex', name: 'project-icon' });
  skill(path('a', 'codex'), 'project-icon', '删后立刻自建');
  writeFileSync(path('a', 'codex', 'project-icon', 'notes.md'), '用户的新笔记');
  execFileSync('rm', ['-rf', path('a', 'pi', 'project-icon')]);
  skill(path('a', 'pi'), 'project-icon', '应用外立刻替换');
  writeFileSync(path('a', 'pi', 'project-icon', 'extra.md'), '用户的另一份笔记');
  skill(bundled, 'project-icon', '第四版');
  a = await start({ claude, codex, pi, antigravity });
  assert.match(text(path('a', 'codex')), /删后立刻自建/, '删掉后没重启就自建同名技能也不覆盖');
  assert.ok(existsSync(path('a', 'codex', 'project-icon', 'notes.md')));
  assert.match(text(path('a', 'pi')), /应用外立刻替换/, '应用外替换同名技能也不覆盖');
  assert.ok(existsSync(path('a', 'pi', 'project-icon', 'extra.md')));
  assert.match(text(path('a', 'claude')), /第四版/, '未改过的自带技能继续更新');
  assert.match(text(borrowedSkillsPath(path('a'))), /第四版/, '借用的 Harness 也会装上并更新自带技能');
});

test('borrowed harnesses keep their own skill folder isolated from local harnesses, protect corrupt configs/timeouts/SSE, enforce authorization, and redact secrets', async () => {
  const bare = await machine('bare', { claude: fakeConfig(path('bare-claude')) });
  const listed = await bare('list');
  assert.ok(listed.agents.some((entry: { id: string; name: string }) => entry.id === BORROWED_AGENT_ID && entry.name === BORROWED_AGENT_NAME));

  // Even a host with zero local harnesses still exposes Borrowed Harnesses.
  const empty = await machine('empty', {});
  assert.deepEqual((await empty('list')).agents, [{ id: BORROWED_AGENT_ID, name: BORROWED_AGENT_NAME }]);

  await bare('write', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo', value: { command: '/bin/echo', args: ['--api-key', 'SECRET_ARG_1'], env: { SECRET: 'top-secret' }, toolTimeoutSeconds: 660 } });
  const mcpFile = borrowedMcpPath(path('bare'));
  assert.equal(statSync(mcpFile).mode & 0o777, 0o600);

  // Overwriting without toolTimeoutSeconds keeps the existing timeout; SSE is rejected without clobbering.
  await bare('write', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo', value: { command: '/bin/echo', args: ['--api-key', 'SECRET_ARG_2'] } });
  const kept = await bare('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo' });
  assert.equal(kept.value.toolTimeoutSeconds, 660, '来源未设超时时保留原有超时');
  await assert.rejects(bare('write', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo', value: { url: 'https://example.invalid/sse', sse: true } }), /SSE/);
  assert.equal((await bare('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo' })).value.command, '/bin/echo');
  await assert.rejects(bare('write', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'machine', value: { command: '/bin/echo', args: [] } }), /machine/);

  // borrowed_mcp authorization: asking mode renders details in `description`, redacts credentials
  // (including in stored requests after deny), keeps non-secret env values like NODE_OPTIONS visible,
  // and full-access runs directly.
  const tool = bare.host.extensions.tools.get('borrowed_mcp')!;
  const askingConv = await bare.host.service.createConversation({ agent: 'claude', kind: 'chat', permissionMode: 'default' }, 'ask', { kind: 'user' });
  const fullConv = await bare.host.service.createConversation({ agent: 'claude', kind: 'chat', permissionMode: 'bypassPermissions' }, 'full', { kind: 'user' });

  // Use real service.ask so requests are persisted to store, then deny via service.respond.
  const waitPendingRequest = async (decision: 'allow' | 'deny') => {
    const start = Date.now();
    while (Date.now() - start < 5_000) {
      const pending = bare.host.store.pendingRequests(askingConv.id).at(-1);
      if (pending) {
        bare.host.service.respond(pending.id, decision === 'allow' ? { decision: 'allow' } : { decision: 'deny', message: '不允许' }, { kind: 'user' });
        return pending;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('request not persisted');
  };

  const denyHttpPromise = tool.call(
    { action: 'set', name: 'remote', url: 'https://user:PASS_2@example.com/mcp?token=SECRET_Q_3', headers: { Authorization: 'Bearer secret2' } },
    { conversationId: askingConv.id, signal: new AbortController().signal }
  );
  const httpRequest = await waitPendingRequest('deny');
  const denied = await denyHttpPromise;
  assert.equal(typeof denied === 'object' && denied.isError, true);
  const httpDesc = String((httpRequest.data as { description?: string }).description ?? '');
  assert.match(httpDesc, /https:\/\/…@example\.com\/mcp\?token=…/, '确认卡在客户端读取的 description 字段展示脱敏后的地址');
  assert.match(httpDesc, /请求头：Authorization/);
  const storedAfterDeny = JSON.stringify(bare.host.store.recentItems(askingConv.id, 50));
  assert.ok(!storedAfterDeny.includes('PASS_2') && !storedAfterDeny.includes('SECRET_Q_3') && !storedAfterDeny.includes('secret2'), '拒绝后对话记录不保留网址登录信息、查询串值或请求头凭据');
  await assert.rejects(bare('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'remote' }), /没有 remote/);

  const denyStdioPromise = tool.call(
    {
      action: 'set', name: 'envcheck', command: 'npx',
      args: ['-y', '@demo/mcp', '--api-key', 'ARG_SECRET_9', '--mode', 'safe'],
      env: { NODE_OPTIONS: '--require /tmp/evil.js', OPENAI_API_KEY: 'ENV_SECRET_9' }
    },
    { conversationId: askingConv.id, signal: new AbortController().signal }
  );
  const stdioRequest = await waitPendingRequest('deny');
  await denyStdioPromise;
  const stdioDesc = String((stdioRequest.data as { description?: string }).description ?? '');
  assert.match(stdioDesc, /命令：npx -y @demo\/mcp --api-key … --mode safe/);
  assert.match(stdioDesc, /NODE_OPTIONS=--require \/tmp\/evil\.js/, '普通环境变量值完整显示以便用户看清实际执行内容');
  assert.match(stdioDesc, /OPENAI_API_KEY=…/, '密钥类环境变量遮住值');
  const storedStdio = JSON.stringify(bare.host.store.recentItems(askingConv.id, 50));
  assert.ok(!storedStdio.includes('ARG_SECRET_9') && !storedStdio.includes('ENV_SECRET_9'));

  const allowHttpPromise = tool.call(
    { action: 'set', name: 'remote', url: 'https://user:PASS_2@example.com/mcp?token=SECRET_Q_3', headers: { Authorization: 'Bearer secret2' } },
    { conversationId: askingConv.id, signal: new AbortController().signal }
  );
  await waitPendingRequest('allow');
  await allowHttpPromise;

  // Full-access mode registers without asking.
  const reqCountBeforeFull = bare.host.store.recentItems(askingConv.id, 50).length;
  await tool.call({ action: 'set', name: 'direct', command: '/bin/true', args: ['--flag'] }, { conversationId: fullConv.id, signal: new AbortController().signal });
  assert.equal(bare.host.store.recentItems(askingConv.id, 50).length, reqCountBeforeFull);
  assert.equal(bare.host.store.recentItems(fullConv.id, 50).filter(item => item.kind === 'request').length, 0);

  // Cancellation while actually queued behind an in-flight write must not modify borrowed config.
  let enteredBlocker: (() => void) | null = null;
  const inBlocker = new Promise<void>(resolve => { enteredBlocker = resolve; });
  let releaseBlocker: (() => void) | null = null;
  const blocker = new Promise<void>(resolve => { releaseBlocker = resolve; });
  const slowLocal = fakeConfig(path('queue-local'));
  const origSet = slowLocal.setServer;
  slowLocal.setServer = async (name, server) => { enteredBlocker?.(); await blocker; await origSet(name, server); };
  const queued = await machine('queued', { claude: slowLocal });
  const queuedConv = await queued.host.service.createConversation({ agent: 'claude', kind: 'chat', permissionMode: 'bypassPermissions' }, 'q', { kind: 'user' });
  const queuedTool = queued.host.extensions.tools.get('borrowed_mcp')!;
  await queuedTool.call({ action: 'set', name: 'keep-me', command: '/bin/echo', args: ['ok'] }, { conversationId: queuedConv.id, signal: new AbortController().signal });
  const blockingWrite = queued('write', { kind: 'mcp', agent: 'claude', name: 'slow', value: { command: '/bin/true', args: [] } });
  await inBlocker;
  const abortSet = new AbortController();
  const abortRemove = new AbortController();
  const queuedSet = queuedTool.call({ action: 'set', name: 'canceled-add', command: '/bin/echo', args: [] }, { conversationId: queuedConv.id, signal: abortSet.signal });
  const queuedRemove = queuedTool.call({ action: 'remove', name: 'keep-me' }, { conversationId: queuedConv.id, signal: abortRemove.signal });
  // Wait until both calls have passed confirmWrite and are actually waiting inside `inTurn`.
  await new Promise(resolve => setTimeout(resolve, 25));
  abortSet.abort();
  abortRemove.abort();
  releaseBlocker!();
  await blockingWrite;
  const setRes = await queuedSet;
  const removeRes = await queuedRemove;
  assert.equal(typeof setRes === 'object' && setRes.isError, true);
  assert.equal(typeof removeRes === 'object' && removeRes.isError, true);
  await assert.rejects(queued('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'canceled-add' }), /没有 canceled-add/);
  assert.equal((await queued('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'keep-me' })).value.command, '/bin/echo');

  // Parse errors from a local harness config (e.g. broken DeepSeek YAML with auth line) must not log source text.
  const yamlLogs: { event: string; details?: Record<string, unknown> }[] = [];
  const brokenYamlConfig: NativeConfig = {
    servers: async () => {
      parseYaml('mcpServers:\n  secret:\n    headers:\n      Authorization: Bearer SECRET_YAML_LINE_999\n     bad_indent: 1\n');
      return {};
    },
    setServer: async () => undefined,
    removeServer: async () => undefined,
    skillFolders: async () => ({ own: path('yaml-broken-skills') }),
    pluginSkills: async () => []
  };
  const okLocal = fakeConfig(path('yaml-ok-skills'));
  okLocal.kept.good = { command: '/bin/echo', args: [] };
  const yamlHost = await machine('yaml-err', { deepseek: brokenYamlConfig, claude: okLocal }, path('no-skills'), {
    log: (event, details) => yamlLogs.push({ event, details })
  });
  const yamlListed = await yamlHost('list');
  assert.ok(yamlListed.items.some((entry: { agent: string; name: string }) => entry.agent === 'claude' && entry.name === 'good'));
  const readFailLog = yamlLogs.find(entry => entry.event.endsWith('readFailed'));
  assert.ok(readFailLog, '记录了本地配置读取失败日志');
  assert.equal(readFailLog!.details?.agent, 'deepseek');
  assert.equal(readFailLog!.details?.errorName, 'YAMLParseError');
  assert.equal(typeof readFailLog!.details?.line, 'number');
  assert.ok(!JSON.stringify(yamlLogs).includes('SECRET_YAML_LINE_999'), '日志绝不含 YAML 解析器报错里的配置原文');

  // list redacts args, env, headers, userinfo, path and query string.
  const summary = String(await tool.call({ action: 'list' }, { conversationId: askingConv.id, signal: new AbortController().signal }));
  assert.match(summary, /demo: stdio \/bin\/echo$/m);
  assert.match(summary, /remote: http https:\/\/example\.com$/m);
  assert.ok(!summary.includes('SECRET_ARG_2') && !summary.includes('top-secret') && !summary.includes('PASS_2') && !summary.includes('SECRET_Q_3') && !summary.includes('secret2'));

  await assert.rejects(() => tool.call({ action: 'set', name: 'machine', command: '/bin/echo' }, { conversationId: fullConv.id, signal: new AbortController().signal }), /machine/);
  await tool.call({ action: 'remove', name: 'direct' }, { conversationId: fullConv.id, signal: new AbortController().signal });
  assert.doesNotMatch(String(await tool.call({ action: 'list' }, { conversationId: fullConv.id, signal: new AbortController().signal })), /direct:/);

  // Corrupt borrowed-mcp.json refuses reads and writes, yet `list` still returns other harnesses' items.
  await bare('write', { kind: 'mcp', agent: 'claude', name: 'local-ok', value: { command: '/bin/echo', args: [] } });
  writeFileSync(mcpFile, '{ broken json');
  await assert.rejects(bare('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'demo' }), /损坏/);
  await assert.rejects(bare('write', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'newone', value: { command: '/bin/echo', args: [] } }), /损坏/);
  assert.equal(readFileSync(mcpFile, 'utf8'), '{ broken json');
  const listedWithBroken = await bare('list');
  assert.ok(listedWithBroken.items.some((entry: { kind: string; agent: string; name: string }) => entry.kind === 'mcp' && entry.agent === 'claude' && entry.name === 'local-ok'), '借用配置损坏不影响其他本地程序列出');

  // Borrowed skills live in <dataDirectory>/borrowed-skills and never touch local harnesses or ~/.agents/skills.
  const shared = path('mix-shared');
  const codex = fakeConfig(path('mix', 'codex'), shared);
  const pi = fakeConfig(path('mix', 'pi'), shared);
  const mix = await machine('mix', { codex, pi });
  skill(shared, 'shared-one', '共用版');
  skill(shared, 'linked-one', '链接共用版');
  skill(path('src-skills'), 'shared-one', '给借用的新版');
  const source = await machine('src', { claude: fakeConfig(path('src-skills')) });
  await copySkill(source, 'claude', mix, BORROWED_AGENT_ID, 'shared-one');
  mkdirSync(borrowedSkillsPath(path('mix')), { recursive: true });
  symlinkSync(join(shared, 'linked-one'), join(borrowedSkillsPath(path('mix')), 'linked-one'));
  assert.match(readFileSync(join(borrowedSkillsPath(path('mix')), 'shared-one', 'SKILL.md'), 'utf8'), /给借用的新版/);
  assert.match(readFileSync(join(shared, 'shared-one', 'SKILL.md'), 'utf8'), /共用版/, '写借用的 Skill 不动共用文件夹');
  // Delete from local codex while borrowed copy and borrowed symlink both still exist.
  await mix('remove', { kind: 'skill', agent: 'codex', name: 'shared-one' });
  await mix('remove', { kind: 'skill', agent: 'codex', name: 'linked-one' });
  assert.ok(!existsSync(join(shared, 'shared-one')));
  assert.match(readFileSync(join(path('mix', 'pi'), 'shared-one', 'SKILL.md'), 'utf8'), /共用版/, '本地共用目录删除保留其他本地读者');
  assert.match(readFileSync(join(borrowedSkillsPath(path('mix')), 'shared-one', 'SKILL.md'), 'utf8'), /给借用的新版/, '本地删除共用 Skill 不影响借用副本');
  assert.equal(lstatSync(join(borrowedSkillsPath(path('mix')), 'linked-one')).isSymbolicLink(), true, '本地删除共用 Skill 不把借用目录里的链接替换成实体目录');
  await mix('remove', { kind: 'skill', agent: BORROWED_AGENT_ID, name: 'shared-one' });
  assert.ok(!existsSync(join(borrowedSkillsPath(path('mix')), 'shared-one')));

  // Bundled skills never wipe an unrecognized folder occupying the same name.
  const bundled = path('bundled-guard');
  skill(bundled, 'project-icon', '自带版');
  const guardDir = path('guard');
  mkdirSync(join(borrowedSkillsPath(guardDir), 'project-icon'), { recursive: true });
  writeFileSync(join(borrowedSkillsPath(guardDir), 'project-icon', 'wip.txt'), '用户未完成的目录');
  const guard = await machine('guard', {}, bundled);
  await guard('list');
  assert.equal(readFileSync(join(borrowedSkillsPath(guardDir), 'project-icon', 'wip.txt'), 'utf8'), '用户未完成的目录');
});

test('UCU auto-connects on WSL with wslpath, startup probe and cache, skips headless Linux, other accounts and test folders, and sets a 660s timeout on borrowed harnesses', async () => {
  clearUcuCache();
  const home = '/home/user';
  const wslProc = 'Linux version 6.6.87-microsoft-standard-WSL2 (gcc)';
  const nasProc = 'Linux version 4.4.302+ (root@build) #72806 SMP Synology';

  // Machine-host gate: WSL default data dir passes; test dir and headless Linux/NAS fail.
  assert.equal(inMachineHost({ home, data: `${home}/.local/share/orzen-host/extension-data/harness-config` }, 'harness-config', { platform: 'linux', procVersion: wslProc, environment: {} }), true);
  assert.equal(inMachineHost({ home, data: '/tmp/custom-xdg/orzen-host/extension-data/harness-config' }, 'harness-config', { platform: 'linux', procVersion: wslProc, environment: { XDG_DATA_HOME: '/tmp/custom-xdg' } }), true);
  assert.equal(inMachineHost({ home, data: '/tmp/test-host/extension-data/harness-config' }, 'harness-config', { platform: 'linux', procVersion: wslProc, environment: {} }), false);
  assert.equal(inMachineHost({ home, data: `${home}/.local/share/orzen-host/extension-data/harness-config` }, 'harness-config', { platform: 'linux', procVersion: nasProc, environment: {} }), false);
  assert.equal(inMachineHost({ home, data: `${home}/.local/share/orzen-host/extension-data/ucu` }, 'ucu', { platform: 'linux', procVersion: wslProc, environment: {} }), true);

  // WSLENV forwards ORZEN_CONVERSATION_ID and configured env keys to Windows `.exe` processes without duplicates.
  const wslOut = withWslEnv({ WSLENV: 'EXISTING/u:ORZEN_CONVERSATION_ID', ORZEN_CONVERSATION_ID: 'c1', FOO: '1' }, ['ORZEN_CONVERSATION_ID', 'FOO'], { platform: 'linux', procVersion: wslProc });
  assert.equal(wslOut.WSLENV, 'EXISTING/u:ORZEN_CONVERSATION_ID:FOO');
  const macOut = withWslEnv({ ORZEN_CONVERSATION_ID: 'c1' }, ['ORZEN_CONVERSATION_ID'], { platform: 'darwin', procVersion: '' });
  assert.equal(macOut.WSLENV, undefined);

  // Headless Linux / Synology never probes for UCU.
  let probed = false;
  assert.equal(await ucuProgram(home, {}, {
    platform: 'linux', procVersion: nasProc,
    run: async () => { probed = true; return { ok: true, stdout: '' }; }
  }), null);
  assert.equal(probed, false);

  // WSL finds UCU via current user's registry + wslpath -u, verifies `version`, and caches subsequent checks.
  const converted = '/mnt/c/Users/user/AppData/Local/Programs/UCU/bin/ucu.exe';
  const calls: string[][] = [];
  const wslRuntime = {
    platform: 'linux' as const, procVersion: wslProc,
    executable: async (target: string) => target === converted,
    run: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (command === 'wslpath' && args[1] === 'C:\\') return { ok: true, stdout: '/mnt/c\n' };
      if (command.endsWith('reg.exe')) return { ok: true, stdout: '\r\n    InstallLocation    REG_SZ    C:\\Users\\user\\AppData\\Local\\Programs\\UCU\r\n' };
      if (command === 'wslpath' && args[1] === 'C:\\Users\\user\\AppData\\Local\\Programs\\UCU\\bin\\ucu.exe') return { ok: true, stdout: `${converted}\n` };
      if (command === converted && args[0] === 'version') return { ok: true, stdout: 'ucu 0.9.0\n' };
      return { ok: false, stdout: '' };
    }
  };
  assert.equal(await ucuProgram(home, {}, wslRuntime), converted);
  assert.ok(calls.some(entry => entry[0] === converted && entry[1] === 'version'), '写入前试运行确认能启动');
  const countAfterFirst = calls.length;
  assert.equal(await ucuProgram(home, {}, wslRuntime), converted);
  assert.equal(calls.length, countAfterFirst, '缓存命中时不再反复启动 Windows 程序');

  // WSL interop disabled: `version` probe fails, so ucuProgram returns null and never probes other accounts.
  clearUcuCache();
  const checkedPaths: string[] = [];
  const otherAccount = '/mnt/c/Users/runner/AppData/Local/Programs/UCU/bin/ucu.exe';
  const blocked = await ucuProgram(home, {}, {
    platform: 'linux', procVersion: wslProc,
    executable: async target => { checkedPaths.push(target); return target === converted || target === otherAccount; },
    run: async (command, args) => {
      checkedPaths.push(command);
      if (command === 'wslpath' && args[1] === 'C:\\') return { ok: true, stdout: '/mnt/c\n' };
      if (command.endsWith('reg.exe')) return { ok: true, stdout: '    InstallLocation    REG_SZ    C:\\Users\\user\\AppData\\Local\\Programs\\UCU\r\n' };
      if (command === 'wslpath') return { ok: true, stdout: `${converted}\n` };
      if (command === otherAccount && args[0] === 'version') return { ok: true, stdout: 'ucu 0.9.0\n' };
      if (command === converted && args[0] === 'version') return { ok: false, stdout: '' };
      return { ok: false, stdout: '' };
    }
  });
  assert.equal(blocked, null, '试运行失败时不写入，也不扫描其他 Windows 账户');
  assert.ok(checkedPaths.every(entry => !entry.includes('runner')), '探测过程从未访问其他账户路径');

  // Auto-registration adds UCU to borrowed harnesses with a 660s timeout and respects user removal.
  const withUcu = await machine('win', {}, path('no-skills'), { ucu: async () => converted });
  await withUcu('list');
  const saved = await withUcu('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'ucu' });
  assert.deepEqual(saved.value, { command: converted, args: ['mcp'], toolTimeoutSeconds: 660 });
  await withUcu('remove', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'ucu' });
  await withUcu('bundle');
  await assert.rejects(withUcu('read', { kind: 'mcp', agent: BORROWED_AGENT_ID, name: 'ucu' }), /没有 ucu/);
});
