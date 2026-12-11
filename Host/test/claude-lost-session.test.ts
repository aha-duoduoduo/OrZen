import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentEvent } from '../src/contracts/agents.ts';
import { ClaudeSession } from '../src/agents/claude/session.ts';
import { fakeClaude } from './fake-claude-query.ts';

const LOST = '2741798f-0000-4000-8000-000000000000';
const SAID = `No conversation found with session ID: ${LOST}`;

/// What Claude Code 2.1.340 wrote, resuming a session whose record was gone (2026-12-10), before
/// the SDK threw `Claude Code returned an error result: <errors>`. Earlier ones only threw.
const RESUME_TARGET_NOT_FOUND = {
  type: 'result', subtype: 'error_during_execution', duration_ms: 0, duration_api_ms: 0, is_error: true, num_turns: 0, stop_reason: null,
  session_id: LOST, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  modelUsage: {}, permission_denials: [], uuid: '8eb5b30a-5e6f-468c-8767-404e6360efb8', errors: [SAID],
  startup_failure_reason: 'resume_target_not_found', result_index: 0
};

async function resumeLost(streams: (claude: ReturnType<typeof fakeClaude>) => void): Promise<AgentEvent & { type: 'turnEnded' }> {
  const home = mkdtempSync(join(tmpdir(), 'claude-lost-'));
  const claude = fakeClaude();
  const events: AgentEvent[] = [];
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: LOST, state: null, cwd: home, model: null, effort: null, permissionMode: null,
    instructions: null, mcpServers: [], attachmentDirectory: home
  }, event => events.push(event), {
    query: ({ prompt }) => claude.make(prompt), claudePath: 'claude', progressSummaries: false,
    environment: async () => ({ CLAUDE_CONFIG_DIR: home }), log: () => {}
  });
  try {
    await session.send({ messageId: 'm1', text: 'zebra', attachments: [], context: [] });
    streams(claude);
    for (let waited = 0; !events.some(event => event.type === 'ended') && waited < 2_000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    const ended = events.filter(event => event.type === 'turnEnded');
    assert.equal(ended.length, 1);
    return ended[0] as AgentEvent & { type: 'turnEnded' };
  } finally {
    await session.close();
    rmSync(home, { recursive: true, force: true });
  }
}

// 2026-12-10: Claude Code deletes session records left 30 days (its `cleanupPeriodDays`); a
// conversation that then got a message failed with "No conversation found with session ID", and
// again on every retry, as the failure read as a passing one. A session that cannot go on has the
// Host start a new one, handed the conversation's records.
test('resuming a session whose record Claude Code deleted fails as one that cannot go on', async () => {
  const recorded = await resumeLost(claude => {
    claude.say(RESUME_TARGET_NOT_FOUND);
    claude.fail(`Claude Code returned an error result: ${SAID}`);
  });
  assert.equal(recorded.failure?.class, 'session');

  const thrown = await resumeLost(claude => claude.fail(`Claude Code returned an error result: ${SAID}`));
  assert.equal(thrown.failure?.class, 'session');
});
