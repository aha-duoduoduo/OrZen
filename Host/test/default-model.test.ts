import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeSession } from '../src/agents/claude/session.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { temporaryDirectory } from './helpers.ts';
import { fakeClaude } from './fake-claude-query.ts';

// 2026-12-20: A conversation set back to "default" stayed on the model it had last run on after
// its process closed, because resuming without a model left Claude Code, Codex and Pi on the
// session's last model. Passing "default" or setModel(undefined) to Claude Code also bypassed the
// user's or project's settings.json model (e.g. opus[1m]).
test('Claude Code resumed or reset to default uses configured model (preserving context suffix) and falls back to default', async () => {
  const dir = temporaryDirectory();
  try {
    const home = join(dir.path, 'claude');
    const cwd = join(dir.path, 'project');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    mkdirSync(home, { recursive: true });

    const open = async (opts: { nativeId: string | null; model?: string | null; env?: Record<string, string>; remote?: { cwd: string } | null }) => {
      const claude = fakeClaude();
      let seen!: Options;
      const session = await ClaudeSession.open({
        conversationId: 'c1', nativeId: opts.nativeId, state: null, cwd, model: opts.model ?? null, effort: null,
        permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path,
        ...(opts.remote ? { remote: opts.remote } : {})
      }, () => {}, {
        query: input => { seen = input.options; return claude.make(input.prompt); },
        claudePath: 'claude', progressSummaries: false,
        environment: async () => ({ CLAUDE_CONFIG_DIR: home, ...(opts.env ?? {}) }),
        log: () => {}
      });
      return { session, seen, claude };
    };

    // Fresh default conversation leaves options.model unset so Claude Code resolves natively.
    const fresh = await open({ nativeId: null });
    assert.equal(fresh.seen.model, undefined);
    await fresh.session.close();

    // Resuming with no configured model passes "default" so Claude Code does not stay on the old model.
    const bare = await open({ nativeId: 'sess-1' });
    assert.equal(bare.seen.model, 'default');
    await bare.session.close();

    // User settings.json model (e.g. opus[1m]) is passed verbatim so 1M context is preserved.
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }));
    const userConfigured = await open({ nativeId: 'sess-1' });
    assert.equal(userConfigured.seen.model, 'opus[1m]');
    await userConfigured.session.close();

    // Project settings override user, local settings override project, settings env overrides model, process env wins all.
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    const proj = await open({ nativeId: 'sess-1' });
    assert.equal(proj.seen.model, 'sonnet');
    await proj.session.close();

    writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ model: 'haiku' }));
    const local = await open({ nativeId: 'sess-1' });
    assert.equal(local.seen.model, 'haiku');
    // Resetting back to default while running also uses the resolved configured model instead of undefined.
    await local.session.update({ model: 'claude-haiku-4-5-20251001' });
    await local.session.update({ model: null });
    assert.deepEqual(local.claude.models, ['claude-haiku-4-5-20251001', 'haiku']);
    await local.session.close();

    // Remote sessions only use settingSources: ['user'], so project/local settings must not apply.
    const remote = await open({ nativeId: 'sess-1', remote: { cwd: '/remote/work' } });
    assert.equal(remote.seen.model, 'opus[1m]');
    await remote.session.close();

    // settings.json env.ANTHROPIC_MODEL takes precedence over settings model; process env wins over both.
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ model: 'opus[1m]', env: { ANTHROPIC_MODEL: 'sonnet[1m]' } }));
    const settingsEnv = await open({ nativeId: 'sess-1', remote: { cwd: '/remote/work' } });
    assert.equal(settingsEnv.seen.model, 'sonnet[1m]');
    await settingsEnv.session.close();

    const procEnv = await open({ nativeId: 'sess-1', env: { ANTHROPIC_MODEL: 'claude-opus-5-5[1m]' } });
    assert.equal(procEnv.seen.model, 'claude-opus-5-5[1m]');
    await procEnv.session.close();
  } finally {
    dir.remove();
  }
});

test('Codex resumed or reset to default passes config or default listed model instead of staying on previous model', async () => {
  const dir = temporaryDirectory();
  const logFile = join(dir.path, 'codex-calls.jsonl');
  const script = join(dir.path, 'codex.mjs');
  writeFileSync(script, `
import { appendFileSync } from 'node:fs';
let buffer = '';
let configModel = process.env.FAKE_CODEX_CONFIG_MODEL || null;
const record = entry => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const req = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (req.id === undefined) continue;
    record({ method: req.method, params: req.params });
    switch (req.method) {
      case 'initialize':
        write({ id: req.id, result: { userAgent: 'codex/0.179.0' } });
        break;
      case 'config/read':
        write({ id: req.id, result: { config: configModel ? { model: configModel } : {} } });
        break;
      case 'model/list':
        write({ id: req.id, result: { data: [{ id: 'gpt-default-listed', displayName: 'Default', isDefault: true }, { id: 'gpt-other', displayName: 'Other' }] } });
        break;
      case 'thread/resume':
        write({ id: req.id, result: { thread: { id: req.params.threadId }, model: req.params.model ?? 'gpt-stale' } });
        break;
      case 'thread/start':
        write({ id: req.id, result: { thread: { id: 't-new' }, model: configModel ?? 'gpt-default-listed' } });
        break;
      case 'turn/start':
        write({ id: req.id, result: { turn: { id: 'turn-1' } } });
        break;
      default:
        write({ id: req.id, result: {} });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
  const executable = join(dir.path, 'codex');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(executable, 0o755);

  const calls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    // 1. config.toml sets a model: resuming default passes it to thread/resume, and in-session reset passes it to turn/start.
    const driver1 = new CodexDriver({
      executablePath: executable,
      environment: async () => ({ ...process.env, FAKE_CODEX_CONFIG_MODEL: 'gpt-from-config' }),
      hostVersion: 'test', log: () => {}
    });
    try {
      const s1 = await driver1.open({
        conversationId: 'c1', nativeId: 't-old', state: null, cwd: dir.path, model: null, effort: null,
        permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path
      }, () => {});
      try {
        assert.equal(s1.model, 'gpt-from-config');
        await s1.update({ model: 'gpt-other' });
        await s1.send({ messageId: 'm1', text: 'one', context: [], attachments: [] });
        await s1.update({ model: null });
        await s1.send({ messageId: 'm2', text: 'two', context: [], attachments: [] });
        assert.equal(s1.model, 'gpt-from-config');
      } finally {
        await s1.close();
      }
    } finally {
      await driver1.stop();
    }

    const firstCalls = calls();
    const resume1 = firstCalls.find(entry => entry.method === 'thread/resume');
    const turns1 = firstCalls.filter(entry => entry.method === 'turn/start');
    assert.equal(resume1?.params?.model, 'gpt-from-config');
    assert.equal(turns1[0]?.params?.model, 'gpt-other');
    assert.equal(turns1[1]?.params?.model, 'gpt-from-config');

    // 2. config.toml omits model: resuming default falls back to model/list isDefault model.
    writeFileSync(logFile, '');
    const driver2 = new CodexDriver({
      executablePath: executable,
      environment: async () => ({ ...process.env, FAKE_CODEX_CONFIG_MODEL: '' }),
      hostVersion: 'test', log: () => {}
    });
    try {
      const s2 = await driver2.open({
        conversationId: 'c2', nativeId: 't-old-2', state: null, cwd: dir.path, model: null, effort: null,
        permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path
      }, () => {});
      try {
        assert.equal(s2.model, 'gpt-default-listed');
      } finally {
        await s2.close();
      }
    } finally {
      await driver2.stop();
    }
    const resume2 = calls().find(entry => entry.method === 'thread/resume');
    assert.equal(resume2?.params?.model, 'gpt-default-listed');
  } finally {
    dir.remove();
  }
});

test('Pi resumed as default switches off the session\'s previous model to the configured or initial default and keeps effort', async () => {
  const dir = temporaryDirectory();
  const agentDir = join(dir.path, 'pi-agent');
  const cwd = join(dir.path, 'project');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  const rpcLog = join(dir.path, 'pi-rpc.jsonl');
  const script = join(dir.path, 'pi.mjs');
  writeFileSync(script, `
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) {
  process.stdout.write('1.10.0\\n');
  process.exit(0);
}
const noSession = process.argv.includes('--no-session');
let current = noSession
  ? { provider: 'xapi', id: 'default-pro' }
  : { provider: 'xapi', id: 'stale-old' };
const available = [
  { provider: 'xapi', id: 'default-pro', name: 'Default Pro', reasoning: true },
  { provider: 'xapi', id: 'project-model', name: 'Project Model', reasoning: true },
  { provider: 'xapi', id: 'stale-old', name: 'Stale Old', reasoning: true }
];
const record = entry => appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(entry) + '\\n');
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const cmd = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (!noSession) record({ type: cmd.type, provider: cmd.provider, modelId: cmd.modelId, level: cmd.level });
    const ok = (data = null) => write({ id: cmd.id, type: 'response', command: cmd.type, success: true, data });
    switch (cmd.type) {
      case 'get_state': ok({ model: current }); break;
      case 'get_available_models': ok({ models: available }); break;
      case 'get_commands': ok({ commands: [] }); break;
      case 'set_model':
        current = { provider: cmd.provider, id: cmd.modelId };
        ok(current);
        break;
      case 'set_thinking_level':
        ok();
        break;
      default:
        ok();
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
  const executable = join(dir.path, 'pi');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(executable, 0o755);

  const readLog = () => readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    const driver = new PiDriver({
      executablePath: executable,
      environment: async () => ({ ...process.env, PI_CODING_AGENT_DIR: agentDir }),
      log: () => {}
    });

    // 1. Project settings.json overrides default model; explicit effort is re-applied after set_model.
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'xapi', defaultModel: 'default-pro' }));
    writeFileSync(join(cwd, '.pi', 'settings.json'), JSON.stringify({ defaultProvider: 'xapi', defaultModel: 'project-model' }));
    const s1 = await driver.open({
      conversationId: 'c1', nativeId: 'pi-sess-1', state: null, cwd, model: null, effort: 'high',
      permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path
    }, () => {});
    try {
      assert.equal(s1.model, 'xapi/project-model');
    } finally {
      await s1.close();
    }
    const log1 = readLog();
    assert.ok(log1.some(entry => entry.type === 'set_model' && entry.provider === 'xapi' && entry.modelId === 'project-model'));
    assert.ok(log1.some(entry => entry.type === 'set_thinking_level' && entry.level === 'high'));

    // 2. When settings.json has no default (or an unavailable one), falls back to Pi's own probed default model.
    writeFileSync(rpcLog, '');
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'xapi', defaultModel: 'deleted-model' }));
    writeFileSync(join(cwd, '.pi', 'settings.json'), JSON.stringify({}));
    const s2 = await driver.open({
      conversationId: 'c2', nativeId: 'pi-sess-2', state: null, cwd, model: null, effort: null,
      permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path
    }, () => {});
    try {
      assert.equal(s2.model, 'xapi/default-pro');
    } finally {
      await s2.close();
    }
  } finally {
    dir.remove();
  }
});

// 2026-12-26: a turn Claude Code began by itself after the model was switched was labelled with the
// model the session had been opened with, though it ran on the new one.
test('a Claude Code session names the model it runs after a switch, and the one Claude Code reports once back on the default', async () => {
  const dir = temporaryDirectory();
  const claude = fakeClaude();
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: dir.path, model: 'claude-opus-5-5', effort: null,
    permissionMode: null, instructions: null, mcpServers: [], attachmentDirectory: dir.path
  }, () => {}, {
    query: input => claude.make(input.prompt), claudePath: 'claude', progressSummaries: false,
    environment: async () => ({ CLAUDE_CONFIG_DIR: dir.path }), log: () => {}
  });
  try {
    await session.update({ model: 'claude-opus-5-6' });
    assert.equal(session.model, 'claude-opus-5-6');
    await session.update({ model: 'default' });
    assert.equal(session.model, null, 'not the one before');
    claude.say({ type: 'system', subtype: 'init', session_id: session.nativeId, model: 'claude-sonnet-5-6' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(session.model, 'claude-sonnet-5-6');
  } finally {
    await session.close();
    dir.remove();
  }
});
