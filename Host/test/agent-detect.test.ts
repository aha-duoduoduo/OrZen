import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentProgram } from '../src/contracts/agents.ts';
import { lateAgent } from '../src/agents/late.ts';
import { macApp } from '../src/contracts/mac-apps.ts';
import { UCU_APP_ID, ucuProgram } from '../src/contracts/ucu.ts';
import { detectAgents } from '../src/core/agent-detect.ts';
import { hasDesktopApp } from '../src/core/desktop-apps.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

function program(version: string | null): AgentProgram {
  return { installable: false, version: async () => version, newest: async () => ({ version: null }), install: async () => undefined };
}

class LocalDriver extends FakeDriver {
  readonly program: AgentProgram;
  readonly signedIn: () => Promise<boolean | null>;
  constructor(id: string, version: string | null, signedIn: () => Promise<boolean | null>) {
    super(id);
    this.program = program(version);
    this.signedIn = signedIn;
  }
}

test('detection says which agents here are installed and signed in, and whether UCU is, without one run elsewhere', async () => {
  const home = temporaryDirectory();
  let asked = 0;
  const agents = new Map([
    ['ready', new LocalDriver('ready', '2.0.0', async () => true)],
    ['signed-out', new LocalDriver('signed-out', '1.0.0', async () => false)],
    ['unsure', new LocalDriver('unsure', '1.0.0', async () => { throw new Error('no answer'); })],
    ['missing', new LocalDriver('missing', null, async () => { asked += 1; return true; })],
    ['elsewhere', new FakeDriver('elsewhere')]
  ]);
  try {
    // Only this home's: the machine running the test may have UCU.app.
    const search = { folders: [join(home.path, 'Applications')], spotlight: false };
    const before = await detectAgents(agents, home.path, search);
    assert.deepEqual(before.agents.map(({ id, installed, version, signedIn }) => ({ id, installed, version, signedIn })), [
      { id: 'ready', installed: true, version: '2.0.0', signedIn: true },
      { id: 'signed-out', installed: true, version: '1.0.0', signedIn: false },
      { id: 'unsure', installed: true, version: '1.0.0', signedIn: null },
      { id: 'missing', installed: false, version: null, signedIn: null }
    ]);
    assert.equal(asked, 0);
    assert.equal(before.ucu.installed, false);
    mkdirSync(join(home.path, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home.path, '.local', 'bin', 'ucu'), '#!/bin/sh\n');
    chmodSync(join(home.path, '.local', 'bin', 'ucu'), 0o755);
    assert.equal((await detectAgents(agents, home.path, search)).ucu.installed, true);
  } finally { home.remove(); }
});

test('UCU downloaded as an app is found by its id, without the link a source install leaves', async () => {
  const home = temporaryDirectory();
  const search = { folders: [join(home.path, 'Applications')], spotlight: false };
  const app = (id: string) => {
    const contents = join(home.path, 'Applications', 'UCU.app', 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`);
    writeFileSync(join(contents, 'MacOS', 'ucu'), '#!/bin/sh\n');
    chmodSync(join(contents, 'MacOS', 'ucu'), 0o755);
    return join(contents, 'MacOS', 'ucu');
  };
  try {
    assert.equal(await ucuProgram(home.path, search), null);
    app('com.example.NotUCU');
    assert.equal(await ucuProgram(home.path, search), null, '同名但不是 UCU 的 App 不算');
    const program = app(UCU_APP_ID);
    assert.equal(await ucuProgram(home.path, search), program);
    mkdirSync(join(home.path, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home.path, '.local', 'bin', 'ucu'), '#!/bin/sh\n');
    chmodSync(join(home.path, '.local', 'bin', 'ucu'), 0o755);
    assert.equal(await ucuProgram(home.path, search), join(home.path, '.local', 'bin', 'ucu'), '有链接时用链接');
  } finally { home.remove(); }
});

test('apps ask the Host what is installed', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new LocalDriver('ready', '2.0.0', async () => true), new FakeDriver('elsewhere')]);
  try {
    const client = await connect(host.port);
    const detected = await client.call('agents.detect');
    assert.deepEqual(detected.agents.map((agent: { id: string }) => agent.id), ['ready']);
    assert.equal(typeof detected.ucu.installed, 'boolean');
    client.socket.close();
  } finally { await host.close(); directory.remove(); }
});

test('an agent whose desktop app is here without its CLI is listed with what is left to do, until it is done', async () => {
  const home = temporaryDirectory();
  const before = process.env.ORZEN_APP_FOLDERS;
  process.env.ORZEN_APP_FOLDERS = join(home.path, 'Applications');
  const contents = join(home.path, 'Applications', 'Codex.app', 'Contents');
  mkdirSync(contents, { recursive: true });
  writeFileSync(join(contents, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>');
  let version: string | null = null;
  let signedIn = false;
  const codex = new LocalDriver('codex', null, async () => signedIn);
  (codex as { program: AgentProgram }).program = { ...program(null), version: async () => version };
  // No app: an agent missing here is not shown.
  const agents = new Map<string, FakeDriver>([['codex', codex], ['opencode', new FakeDriver('opencode')]]);
  const search = { folders: [join(home.path, 'Applications')], spotlight: false };
  const setup = async () => (await detectAgents(agents, home.path, search)).agents.map(({ id, installed, setup }) => ({ id, installed, missing: setup?.missing ?? null }));
  try {
    assert.deepEqual(await setup(), [{ id: 'codex', installed: false, missing: 'program' }]);
    version = '0.174.0';
    assert.deepEqual(await setup(), [{ id: 'codex', installed: true, missing: 'signIn' }]);
    signedIn = true;
    assert.deepEqual(await setup(), [{ id: 'codex', installed: true, missing: null }]);
  } finally {
    if (before === undefined) delete process.env.ORZEN_APP_FOLDERS; else process.env.ORZEN_APP_FOLDERS = before;
    home.remove();
  }
});

test('first-launch detection probes late agents so CLI-only Antigravity, OpenCode and DeepSeek are not missed', async () => {
  const home = temporaryDirectory();
  const before = process.env.ORZEN_APP_FOLDERS;
  process.env.ORZEN_APP_FOLDERS = join(home.path, 'Applications');
  try {
    const agents = new Map([
      ['opencode', lateAgent('opencode', 'OpenCode', async () => new LocalDriver('opencode', '1.19.3', async () => true))],
      ['deepseek', lateAgent('deepseek', 'DeepSeek', async () => null)]
    ]);
    const detected = await detectAgents(agents, home.path, { folders: [join(home.path, 'Applications')], spotlight: false });
    assert.deepEqual(detected.agents.map(({ id, installed, version }) => ({ id, installed, version })), [
      { id: 'opencode', installed: true, version: '1.19.3' }
    ]);
  } finally {
    if (before === undefined) delete process.env.ORZEN_APP_FOLDERS; else process.env.ORZEN_APP_FOLDERS = before;
    home.remove();
  }
});

test('desktop app lookup skips Spotlight when found in the usual folders and runs Spotlight at most once per bundle id without blocking', async () => {
  const home = temporaryDirectory();
  const apps = join(home.path, 'Applications');
  mkdirSync(apps, { recursive: true });
  try {
    let spotlightCalls = 0;
    let ticked = false;
    const missing = await hasDesktopApp('codex', home.path, {
      folders: [apps],
      spotlight: async () => {
        spotlightCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 20));
        return [];
      }
    });
    assert.equal(missing, false);
    assert.equal(spotlightCalls, 1, '同一个标识两个文件名只查一次 Spotlight');

    const contents = join(apps, 'Codex.app', 'Contents');
    mkdirSync(contents, { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string></dict></plist>');
    spotlightCalls = 0;
    const found = await macApp(['ChatGPT.app', 'Codex.app'], 'com.openai.codex', home.path, {
      folders: [apps],
      spotlight: async () => { spotlightCalls += 1; return []; }
    });
    assert.equal(found, join(apps, 'Codex.app'));
    assert.equal(spotlightCalls, 0, '常用目录找到时不再查 Spotlight');

    const timer = setTimeout(() => { ticked = true; }, 5);
    await macApp('Missing.app', 'com.example.missing', home.path, {
      folders: [apps],
      spotlight: async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return [];
      }
    });
    clearTimeout(timer);
    assert.equal(ticked, true, '查 Spotlight 时不阻塞事件循环');
  } finally {
    home.remove();
  }
});
