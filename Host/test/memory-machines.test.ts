import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { projectFolder } from '../src/agents/claude/session-files.ts';
import { ClaudeChoice, THIS_MACHINE } from '../src/agents/remote/claude-choice.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost } from '../src/app.ts';
import { memory } from '../src/extensions/memory/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, testHost } from './helpers.ts';

const environment = async () => ({ ...process.env, SHELL: '/bin/sh' });
const told = (driver: FakeDriver) => driver.latest.options.instructions ?? '';

test('a project\'s memory stays on its machine whichever machine runs Claude Code: one for every agent, what the other kept merged in once', async () => {
  const directory = temporaryDirectory();
  const cwd = join(realpathSync(directory.path), 'project');
  mkdirSync(cwd);
  // The Mac runs Claude Code for HK; until now it kept its own memory in the folder kept for HK's.
  const mac = new FakeDriver('claude-code');
  mac.memoryFolder = async folder => join(folder, 'memory');
  const runner = await startHost({ config: await machineConfig(join(directory.path, 'mac'), 'Mac'), agents: [mac], remote: { runs: mac }, log: () => undefined, version: packageVersion() });
  const left = join(directory.path, 'mac', 'remote-workspaces', 'HK', createHash('sha256').update(cwd).digest('hex').slice(0, 24), 'memory');
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, 'MEMORY.md'), '- [甲乙](ab.md) — 丙丁\n- [戊己](same.md) — 庚辛\n');
  writeFileSync(join(left, 'ab.md'), '壬癸\n');
  writeFileSync(join(left, 'same.md'), '子丑\n');
  // HK's memory for the project, where its own Claude Code keeps it, not installed or not.
  const here = new FakeDriver('claude-code');
  const kept = join(directory.path, 'hk-claude', 'memory');
  here.memoryFolder = async folder => (folder === cwd ? kept : null);
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'MEMORY.md'), '- [寅卯](ab.md) — 辰巳\n- [戊己](same.md) — 庚辛\n');
  writeFileSync(join(kept, 'ab.md'), '午未\n');
  writeFileSync(join(kept, 'same.md'), '子丑\n');
  const pi = new FakeDriver('pi');
  const choice = new ClaudeChoice(here, new RemoteDriver({ runner: 'Mac', environment, log: () => {} }), 'Mac');
  const user = await startHost({
    config: await machineConfig(join(directory.path, 'hk'), 'HK'), agents: [choice, pi], extensions: [memory()],
    remote: { runs: here, uses: choice }, log: () => undefined, version: packageVersion()
  });
  enrollMachines([runner, user]);
  assert.ok(await user.machines.ready(runner.info.id, 10_000));
  const say = (agent: string, text: string) => user.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent, kind: 'project', cwd }, text });
  try {
    await say('claude-code', '一');
    assert.equal(mac.sessions.length, 1);
    assert.match(told(mac), new RegExp(`in ${kept} on the machine you work on: yours`), 'Mac 上的 Claude 记在 HK 上');
    assert.match(told(mac), /寅卯[\s\S]*甲乙/, '原来的与合进来的都在索引里');
    assert.equal(readFileSync(join(kept, 'ab.md'), 'utf8'), '午未\n');
    assert.equal(readFileSync(join(kept, 'ab-2.md'), 'utf8'), '壬癸\n', '同名不同内容的另存');
    assert.match(readFileSync(join(kept, 'MEMORY.md'), 'utf8'), /\[甲乙\]\(ab-2\.md\)/);
    assert.equal(readFileSync(join(kept, 'MEMORY.md'), 'utf8').match(/戊己/g)!.length, 1, '已有的不重复');
    assert.deepEqual(readdirSync(left), [], 'Mac 上的那份交出后删掉');

    await say('pi', '二');
    assert.match(told(pi), new RegExp(`Fake claude-code's memory for it, in ${kept}`));
    assert.match(told(pi), /甲乙/);

    // Its own Claude Code from now on: the same memory, read by itself.
    const client = await connect(user.port);
    await client.call('agents.configure', { agent: 'claude-code', values: { machine: THIS_MACHINE } });
    client.socket.close();
    await say('claude-code', '三');
    assert.equal(here.sessions.length, 1);
    assert.doesNotMatch(told(here), /memory shared/, '本机的 Claude 读自己的');
    await say('pi', '四');
    assert.match(told(pi), new RegExp(`in ${kept}`), '换主机不分叉');
  } finally {
    await user.close();
    await runner.close();
    directory.remove();
  }
});

test('with Claude Code not installed, the other agents share its memory where it would keep it, so one installed later finds it', async () => {
  const directory = temporaryDirectory();
  const home = join(directory.path, 'claude-home');
  const cwd = join(realpathSync(directory.path), 'project');
  mkdirSync(cwd);
  // Its folder is where Claude Code would keep it, whether its program is there or not.
  const claude = new ClaudeDriver({ executablePath: join(directory.path, 'none'), dataDirectory: directory.path, environment: async () => ({ ...process.env, CLAUDE_CONFIG_DIR: home }), log: () => {} });
  const codex = new FakeDriver('codex');
  const host = await testHost(directory.path, [claude, codex], [memory()]);
  try {
    await host.service.send({ requestId: 'c', from: { kind: 'user' }, create: { agent: 'codex', kind: 'project', cwd }, text: '甲' });
    const folder = join(projectFolder(home, cwd), 'memory');
    assert.match(told(codex), new RegExp(`Claude Code's memory for it, in ${folder}`));
    assert.ok(!existsSync(folder), '用到时才建');
  } finally {
    await host.close();
    directory.remove();
  }
});
