// End-to-end check of the effort a Claude Code conversation runs at, against Claude Code on this
// machine: with none chosen it runs the default the model list shows, which follows the user's
// own settings; one chosen while the conversation runs is the one the next turn takes; cleared, the
// next turn is back to the default. Claude Code tells Bash the level as CLAUDE_EFFORT. It also
// prints the default model and effort Codex's list gives. Made-up conversations only.
//
//   node --disable-warning=ExperimentalWarning scripts/effort-e2e.ts
import assert from 'node:assert/strict';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import type { AgentStatus } from '../src/contracts/agents.ts';
import { hostVersion } from '../src/server/version.ts';
import { e2eConfig, runE2E, step, turn, type Client } from './e2e-client.ts';

const ASK = 'Run the shell command `echo EFFORT=$CLAUDE_EFFORT` with the Bash tool and reply with its output only.';

async function effortOfTurn(client: Client, params: { conversationId?: string; create?: Record<string, unknown> }): Promise<{ conversationId: string; effort: string }> {
  const { conversationId, answer } = await turn(client, { ...params, text: ASK }, { timeoutMs: 240_000 });
  const effort = /EFFORT=(\w*)/.exec(answer)?.[1];
  assert.ok(effort !== undefined, `回答里没有强度：${answer}`);
  return { conversationId, effort };
}

await runE2E('effort', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    return startHost({
      config: e2eConfig(root, project, token), log,
      agents: [
        new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
        new CodexDriver({ executablePath: null, environment, hostVersion: hostVersion(), log })
      ]
    });
  },
  steps: async ({ client, project }) => {
    await client.call('sync', { since: 0 });
    const { agents } = await client.call('agents.list', {}) as { agents: AgentStatus[] };
    const claude = agents.find(agent => agent.id === 'claude-code')!;
    const codex = agents.find(agent => agent.id === 'codex');
    console.log(`  Claude Code：${claude.models.map(model => `${model.id} ${model.defaultEffort ?? '—'}`).join('，')}`);
    const codexDefault = codex?.models.find(model => model.default);
    console.log(`  Codex：默认 ${codexDefault?.id ?? '没有标出'}，强度 ${codex?.models.map(model => `${model.id} ${model.defaultEffort ?? '—'}`).join('，')}`);
    const shown = claude.models.find(model => model.id === 'default')?.defaultEffort;
    assert.ok(shown, '默认模型没有默认强度');

    step('没选强度：跑的是列表里的默认');
    const first = await effortOfTurn(client, { create: { agent: 'claude-code', kind: 'project', cwd: project, permissionMode: 'bypassPermissions' } });
    console.log(`  列表 ${shown}，实际 ${first.effort}`);
    assert.equal(first.effort, shown);

    const chosen = shown === 'low' ? 'medium' : 'low';
    step(`对话进行中选 ${chosen}`);
    await client.call('conversation.update', { id: first.conversationId, effort: chosen });
    const second = await effortOfTurn(client, { conversationId: first.conversationId });
    console.log(`  实际 ${second.effort}`);
    assert.equal(second.effort, chosen);

    step('清除强度：回到默认');
    await client.call('conversation.update', { id: first.conversationId, effort: null });
    const third = await effortOfTurn(client, { conversationId: first.conversationId });
    console.log(`  实际 ${third.effort}`);
    assert.equal(third.effort, shown);
  }
});
