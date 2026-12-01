// Each agent's own configuration through its real program, in temporary folders: what the extension
// writes is what the program then reads. Needs `claude`, `codex` and `pi` installed; no login is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { putBundledSkills } from '../src/extensions/harness-config/bundled.ts';

const root = mkdtempSync(join(tmpdir(), 'orzen-harness-config-'));
const environment = async (): Promise<NodeJS.ProcessEnv> => ({
  ...process.env,
  CLAUDE_CONFIG_DIR: join(root, 'claude'),
  CODEX_HOME: join(root, 'codex'),
  PI_CODING_AGENT_DIR: join(root, 'pi')
});
const values = await environment();
const log = () => {};
for (const name of ['claude', 'codex', 'pi']) mkdirSync(join(root, name));

const tool = { command: '/bin/echo', args: ['mcp'], env: { TOKEN: 'value' } };
const web = { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer x' } };

const claude = new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log });
await claude.nativeConfig.setServer('tool', tool);
await claude.nativeConfig.setServer('web', web);
assert.deepEqual((await claude.nativeConfig.servers()).tool!.args, ['mcp']);
const claudeListed = execFileSync('claude', ['mcp', 'get', 'web'], { env: values, encoding: 'utf8' });
assert.match(claudeListed, /example\.invalid/);
await claude.nativeConfig.setServer('tool', { ...tool, args: ['again'] });
assert.deepEqual((await claude.nativeConfig.servers()).tool!.args, ['again'], '替换，不是报错说已存在');
await claude.nativeConfig.removeServer('web');
assert.deepEqual(Object.keys(await claude.nativeConfig.servers()), ['tool']);
console.log('Claude Code: 写入、替换、移除，`claude mcp get` 读到');

const toml = join(root, 'codex', 'config.toml');
writeFileSync(toml, '# 用户自己的注释\nmodel = "x"\n\n[mcp_servers.keep]\ncommand = "/bin/keep"\nenv_vars = ["HOME"]\nenabled = false\n');
const codex = new CodexDriver({ executablePath: null, environment, hostVersion: '0', log });
try {
  const before = await codex.nativeConfig.servers();
  assert.equal(before.keep!.disabled, true);
  await codex.nativeConfig.setServer('tool', { ...tool, toolTimeoutSeconds: 450 });
  await codex.nativeConfig.setServer('web', web);
  await codex.nativeConfig.setServer('keep', { command: '/bin/new', args: ['x'] });
  const written = readFileSync(toml, 'utf8');
  assert.match(written, /# 用户自己的注释/, '注释留下');
  assert.match(written, /tool_timeout_sec = 450/);
  assert.match(written, /env_vars = \["HOME"\]/, '只有 Codex 才有的字段留下');
  assert.match(written, /enabled = false/);
  const servers = await codex.nativeConfig.servers();
  assert.equal(servers.tool!.toolTimeoutSeconds, 450);
  assert.deepEqual(servers.web!.headers, web.headers);
  assert.equal(servers.keep!.command, '/bin/new');
  await codex.nativeConfig.removeServer('web');
  await codex.nativeConfig.removeServer('keep');
  assert.deepEqual(Object.keys(await codex.nativeConfig.servers()), ['tool']);
  assert.doesNotMatch(readFileSync(toml, 'utf8'), /keep|example\.invalid/);
  const listed = execFileSync('codex', ['mcp', 'list'], { env: values, encoding: 'utf8' });
  assert.match(listed, /tool/);

  // A folder put in place while the App Server runs: what `/skill` offers has to see it.
  const skill = join(root, 'codex', 'skills', 'fresh');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: fresh\ndescription: 新的\n---\n内容');
  const commands = await codex.commands(tmpdir());
  assert.ok(commands.some(command => command.name === 'fresh'), '`/fresh` 出现在命令列表');
  console.log('Codex: 写入、替换、移除，注释和独有字段留下，`codex mcp list` 读到，新 Skill 进入命令列表');
} finally {
  await codex.stop();
}

const pi = new PiDriver({ executablePath: null, environment, log });
await pi.nativeConfig.setServer('tool', { command: '/bin/echo', args: ['mcp'] });
const piListed = (() => {
  try {
    return execFileSync('pi', ['mcp', 'list'], { env: values, encoding: 'utf8', timeout: 60_000 });
  } catch (error) {
    // It exits with 1 when a server does not connect, which /bin/echo will not.
    return String((error as { stdout?: string }).stdout ?? '');
  }
})();
assert.match(piListed, /tool/);
await pi.nativeConfig.removeServer('tool');
assert.deepEqual(await pi.nativeConfig.servers(), {});
console.log('Pi: 写入、移除，`pi mcp list` 读到');

// The Host's own skills, with the home folder in here too: the shared folder is under it.
const away = async (): Promise<NodeJS.ProcessEnv> => ({ ...await environment(), HOME: join(root, 'home') });
const agents = [
  { agent: 'claude', config: new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: away, log }).nativeConfig },
  { agent: 'pi', config: new PiDriver({ executablePath: null, environment: away, log }).nativeConfig }
];
const later = new CodexDriver({ executablePath: null, environment: away, hostVersion: '0', log });
try {
  agents.push({ agent: 'codex', config: later.nativeConfig });
  const { put, failed } = await putBundledSkills(agents, {});
  assert.deepEqual(failed, []);
  assert.deepEqual(put.sort(), ['claude/project-icon', 'codex/project-icon', 'pi/project-icon']);
  assert.match(readFileSync(join(root, 'claude', 'skills', 'project-icon', 'SKILL.md'), 'utf8'), /name: project-icon/);
  const commands = await later.commands(tmpdir());
  assert.ok(commands.some(command => command.name === 'project-icon'), 'Codex 的命令列表里有 `/project-icon`');
  console.log('Host 自带的 Skill：装进各自的文件夹，Codex 的命令列表里有它');
} finally {
  await later.stop();
}

rmSync(root, { recursive: true, force: true });
