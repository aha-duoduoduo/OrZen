import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { deepSeekNativeConfig } from '../src/agents/acp/deepseek-config.ts';
import { openCodeNativeConfig } from '../src/agents/acp/opencode-config.ts';
import type { NativeConfig, NativeServer } from '../src/contracts/agents.ts';
import { harnessConfig } from '../src/extensions/harness-config/index.ts';
import { FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

// OpenCode's and DeepSeek Harness's own files, as their versions here read them (OpenCode 1.19.3,
// dsh 0.2.1-rc.2), and UCU put into every agent. Made-up folders only.

let directory: ReturnType<typeof temporaryDirectory>;
const hosts: Host[] = [];
beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  directory.remove();
});
const path = (...parts: string[]) => join(directory.path, ...parts);

test('OpenCode\'s `mcp`: its own forms, what only it has kept, one turned off kept off, and a file with comments read but not rewritten', async () => {
  const folder = path('config', 'opencode');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'opencode.json');
  writeFileSync(file, JSON.stringify({
    $schema: 'https://opencode.ai/config.json', model: 'x/y',
    mcp: {
      local: { type: 'local', command: ['/bin/tool', '--flag'], environment: { KEY: 'v' }, enabled: false, timeout: 9000 },
      remote: { type: 'remote', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' }, oauth: false }
    }
  }));
  const config = openCodeNativeConfig(async () => ({ XDG_CONFIG_HOME: path('config'), HOME: path('home') }));
  assert.deepEqual(await config.servers(), {
    local: { command: '/bin/tool', args: ['--flag'], env: { KEY: 'v' }, toolTimeoutSeconds: 9, disabled: true },
    remote: { url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } }
  });

  await config.setServer('local', { command: '/bin/new', args: ['mcp'] });
  await config.setServer('remote', { url: 'https://y/mcp' });
  await config.setServer('ucu', { command: '/A/ucu', args: ['mcp'], toolTimeoutSeconds: 660 });
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(written.model, 'x/y');
  assert.deepEqual(written.mcp.local, { enabled: false, timeout: 9000, type: 'local', command: ['/bin/new', 'mcp'] }, '停用和来源没有的超时留下');
  assert.deepEqual(written.mcp.remote, { oauth: false, type: 'remote', url: 'https://y/mcp' }, '只有 OpenCode 有的字段留下');
  assert.deepEqual(written.mcp.ucu, { type: 'local', command: ['/A/ucu', 'mcp'], timeout: 660_000 });
  await config.removeServer('local');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).mcp), ['remote', 'ucu']);
  assert.deepEqual(await config.skillFolders(), { own: join(folder, 'skills'), shared: join(path('home'), '.agents', 'skills') });

  // `opencode.jsonc` is the one it reads; with comments it is read, never rewritten without them.
  writeFileSync(join(folder, 'opencode.jsonc'), '{\n  // 说明\n  "mcp": { "web": { "type": "remote", "url": "https://z//mcp", }, },\n}\n');
  assert.deepEqual(await config.servers(), { web: { url: 'https://z//mcp' } });
  await assert.rejects(config.setServer('ucu', { command: '/A/ucu' }), /注释/);
});

// 1.4.10 and before do not start with a server's `cwd` in the file (2026-12-13).
test('an OpenCode that does not know a server\'s working directory gets the server without it, and the user is told', async () => {
  const file = path('config', 'opencode', 'opencode.json');
  const written = () => JSON.parse(readFileSync(file, 'utf8')).mcp.tool;
  const of = (version: string) => openCodeNativeConfig(async () => ({ XDG_CONFIG_HOME: path('config'), HOME: path('home') }), async () => version);
  const server = { command: '/bin/tool', cwd: '/work' };
  await assert.rejects(of('1.4.10').setServer('tool', server), /没有带上工作目录：OpenCode 1\.4\.10/);
  assert.deepEqual(written(), { type: 'local', command: ['/bin/tool'] });
  await of('1.4.11').setServer('tool', server);
  assert.equal(written().cwd, '/work');
});

test('DeepSeek\'s servers are its MCP client\'s entries in its patches: new ones in the home\'s, the profile\'s endpoint never touched', async () => {
  const home = path('dsh');
  const profilePatch = join(home, 'profiles', 'acp', 'cordis.patch.yml');
  const homePatch = join(home, 'cordis.patch.yml');
  mkdirSync(join(profilePatch, '..'), { recursive: true });
  const profileText = `# Your patch layer for this dsh profile
- id: llm-deepseek
  config:
    # 网关
    baseURL: https://gw.example/v1
- insert:
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: github
        transport: stdio
        command: npx
        args: ['-y', 'server-github']
        reconnect: { enabled: false }
`;
  writeFileSync(profilePatch, profileText);
  const config = deepSeekNativeConfig(async () => ({ DSH_HOME: home, HOME: path('home') }));
  assert.deepEqual(await config.servers(), { github: { command: 'npx', args: ['-y', 'server-github'] } });

  await config.setServer('ucu', { command: '/A/ucu', args: ['mcp'], toolTimeoutSeconds: 660 });
  await config.setServer('web', { url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } });
  assert.equal(readFileSync(profilePatch, 'utf8'), profileText, '新加的不碰接入配置里的地址');
  assert.equal(readFileSync(homePatch, 'utf8'), `- insert:
    - id: mcp-ucu
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: ucu
        transport: stdio
        command: /A/ucu
        args:
          - mcp
        toolCallTimeoutMs: 660000
    - id: mcp-web
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: web
        transport: streamable-http
        url: https://x/mcp
        headers:
          Authorization: Bearer t
`);
  assert.equal(statSync(homePatch).mode & 0o777, 0o600);

  // One in the profile's patch is changed there, with the address, its comments and what only it has as they were.
  await config.setServer('github', { command: 'npx', args: ['-y', 'server-github@2'] });
  const changed = readFileSync(profilePatch, 'utf8');
  assert.ok(changed.startsWith(profileText.split('- insert:')[0]!), '地址那一条和注释原样');
  assert.match(changed, /server-github@2/);
  assert.match(changed, /enabled: false/);
  await config.removeServer('github');
  assert.equal(readFileSync(profilePatch, 'utf8'), profileText.split('- insert:')[0]);
  await config.removeServer('ucu');
  await config.removeServer('web');
  assert.equal(readFileSync(homePatch, 'utf8'), '[]\n', '空的补丁会让它起不来，留一个空列表');
  assert.deepEqual(await config.servers(), {});
  await assert.rejects(config.setServer('old', { url: 'https://x', sse: true }), /SSE/);
  assert.deepEqual(await config.skillFolders(), { own: join(home, 'skills'), shared: join(path('home'), '.agents', 'skills') });
});

/// A configuration kept in memory.
function fakeConfig(servers: Record<string, NativeServer> = {}): NativeConfig & { kept: Record<string, NativeServer> } {
  const kept = { ...servers };
  return {
    kept,
    servers: async () => kept,
    setServer: async (name, server) => { kept[name] = server; },
    removeServer: async name => { delete kept[name]; },
    skillFolders: async () => ({ own: path('skills', String(Math.random())) }),
    pluginSkills: async () => []
  };
}

// UCU goes into the user's agents' own configuration: one the user took out must stay out.
test('UCU goes into every agent without one, with a long timeout where calls time out after a minute, and stays out where the user removed it', async () => {
  let program: string | null = null;
  const start = async (configs: Record<string, NativeConfig>) => {
    await Promise.all(hosts.splice(0).map(host => host.close()));
    const drivers = Object.entries(configs).map(([id, config]) => Object.assign(new FakeDriver(id), { nativeConfig: config }));
    const host = await testHost(path('host'), drivers, [harnessConfig({ skills: path('no-skills'), ucu: () => program })]);
    hosts.push(host);
    const call = (method: string) => host.extensions.methods.get(`harness-config.${method}`)!({}, { connectionId: null, user: { kind: 'user' } });
    await call('list');
    return call;
  };
  const claude = fakeConfig({ ucu: { command: '/own/ucu', args: ['mcp'] } });
  const codex = fakeConfig();
  const pi = fakeConfig();
  let call = await start({ claude, codex, pi });
  assert.deepEqual(codex.kept, {}, '没有 UCU 时不加');

  // The Mac's first start installed it.
  program = '/A/UCU.app/Contents/MacOS/ucu';
  await call('bundle');
  assert.deepEqual(claude.kept.ucu, { command: '/own/ucu', args: ['mcp'] }, '已有的不动');
  assert.deepEqual(codex.kept.ucu, { command: program, args: ['mcp'] });
  assert.deepEqual(pi.kept.ucu, { command: program, args: ['mcp'], toolTimeoutSeconds: 660 });

  delete codex.kept.ucu;
  const opencode = fakeConfig();
  call = await start({ claude, codex, pi, opencode });
  assert.equal(codex.kept.ucu, undefined, '用户删了的不再加回');
  assert.equal(opencode.kept.ucu?.toolTimeoutSeconds, 660, '后来装的也加上');
});
