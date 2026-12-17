import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { claudeNativeConfig } from '../src/agents/claude/config.ts';
import type { NativeConfig, NativeServer } from '../src/contracts/agents.ts';
import { harnessConfig } from '../src/extensions/harness-config/index.ts';
import { install, receive } from '../src/extensions/harness-config/skills.ts';
import { replaceFolder } from '../src/extensions/shared/files.ts';
import { FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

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
async function machine(name: string, configs: Record<string, NativeConfig>, skills = path('no-skills')) {
  const drivers = Object.entries(configs).map(([id, config]) => {
    const driver = new FakeDriver(id);
    driver.nativeConfig = config;
    return driver;
  });
  const host = await testHost(join(directory.path, name), drivers, [harnessConfig({ skills })]);
  hosts.push(host);
  return async (method: string, params: Record<string, unknown> = {}) =>
    await host.extensions.methods.get(`harness-config.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;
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
});
