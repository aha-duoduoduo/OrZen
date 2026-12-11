import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeSession } from '../src/agents/claude/session.ts';
import { fakeClaude } from './fake-claude-query.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// 2026-12-08: a message joining while Claude wrote a long tool call went in with priority "now",
// which aborted the stream: the call half written was dropped without a word to the model, which
// then wrote it again, three times over, and said it had sent what never went.
test('a message joining while Claude writes a tool call goes in once the call is written, and at once otherwise', async () => {
  const home = mkdtempSync(join(tmpdir(), 'claude-steer-'));
  const claude = fakeClaude();
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: home, model: null, effort: null, permissionMode: null,
    instructions: null, mcpServers: [], attachmentDirectory: home
  }, () => {}, {
    query: ({ prompt }) => claude.make(prompt), claudePath: 'claude', progressSummaries: false,
    environment: async () => ({ CLAUDE_CONFIG_DIR: home }), log: () => {}
  });
  const message = (id: string) => ({ messageId: id, text: 'zebra', attachments: [], context: [] });
  try {
    await session.send(message('m1'));
    claude.stream({ type: 'message_start', message: { id: 'a1' } });
    claude.stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'mcp__orzen__conversation_send', input: {} } });
    claude.stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text":"quartz' } });
    await settle();
    await session.steer(message('m2'));
    await settle();
    assert.deepEqual(claude.sent.map(sent => sent.uuid), ['m1'], 'not while the call is written');
    claude.stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' apple"}' } });
    claude.stream({ type: 'content_block_stop', index: 0 });
    await settle();
    assert.deepEqual(claude.sent.map(sent => [sent.uuid, sent.priority]), [['m1', undefined], ['m2', 'now']]);

    claude.stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    claude.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'kiwi' } });
    await settle();
    await session.steer(message('m3'));
    assert.deepEqual(claude.sent.at(-1)?.uuid, 'm3', 'while text is written, at once');
  } finally {
    await session.close();
    rmSync(home, { recursive: true, force: true });
  }
});
