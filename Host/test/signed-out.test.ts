import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { startHost } from '../src/app.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, FakeDriver, temporaryDirectory, testConfig, waitFor } from './helpers.ts';

const user = { kind: 'user', client: 'iPhone' } as const;

/// 2026-12-04: Claude Code installed but not signed in answered "Not logged in · Please run /login"
/// to the Host's request for a title, which became the title of every new conversation, whatever
/// agent it ran.
test('a Claude Code that is not signed in is shown so, and its error does not become a title', async () => {
  const directory = temporaryDirectory();
  const claude = join(directory.path, 'claude');
  writeFileSync(claude, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-claude.ts')} "$@"\n`);
  chmodSync(claude, 0o755);
  const logged: string[] = [];
  const driver = new ClaudeDriver({ executablePath: claude, dataDirectory: directory.path, environment: async () => process.env, log: () => undefined });
  const host = await startHost({
    config: testConfig(directory.path), log: event => logged.push(event), version: packageVersion(), extensions: [titles()], agents: [new FakeDriver(), driver]
  });
  try {
    // Out of usage or given a model it lacks, it answers the same way, signed in.
    await assert.rejects(driver.generate({ prompt: '甲乙', model: null }), /Not logged in/);

    const client = await connect(host.port);
    const { agents } = await client.call('agents.list');
    const listed = agents.find((agent: Record<string, unknown>) => agent.id === 'claude-code');
    assert.equal(listed.available, false);
    assert.equal(listed.reason, 'Claude Code 没有登录');

    // Set for the conversation's Harness by hand, it is asked all the same.
    await client.call('extensions.configure', { name: 'titles', values: { generators: { fake: { agent: 'claude-code', model: null } } } });
    const sent = await host.service.send({ requestId: 't', from: user, create: { agent: 'fake', kind: 'chat' }, text: '甲乙丙丁的标题' });
    await waitFor(() => logged.some(event => event.endsWith('titles.failed')) || host.store.conversation(sent.conversationId)?.titleSource === 'generated', 30_000);
    assert.equal(host.store.conversation(sent.conversationId)?.title, '甲乙丙丁的标题');
    assert.equal(host.store.conversation(sent.conversationId)?.titleSource, 'auto');
    client.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});
