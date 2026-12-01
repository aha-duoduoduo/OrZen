// End-to-end check of working across agents with the real Claude Code, Codex and Pi on this
// machine: Codex handing tasks to Claude (delegate), including one whose permission request is
// answered in Codex's conversation, Claude handing a task to Pi's model, and a Claude conversation
// starting a Codex one for a role and getting its answer back (relay). Switching agents is replay-e2e.ts's. It runs on a free port with a
// temporary data directory and uses cheap models; it costs a few cents. Pi's step runs when Pi has
// a model; E2E_PI_MODEL picks it.
//
//   [ORZEN_CODEX_PATH=/path/to/codex] node --disable-warning=ExperimentalWarning scripts/orchestration-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { assistantTexts, completes, e2eConfig, ended, finished, pendingRequest, runE2E, step, turn } from './e2e-client.ts';

const CLAUDE_MODEL = process.env.E2E_MODEL ?? 'haiku';
const CODEX_EFFORT = process.env.E2E_EFFORT ?? 'low';

await runE2E('orchestration', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const host = await startHost({
      config: e2eConfig(root, project, token),
      log,
      agents: [
        new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
        new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }),
        new PiDriver({ executablePath: null, environment, log })
      ],
      extensions: [delegate(), relay()]
    });
    host.extensions.configure('delegate', { waitMinutes: 10 });
    return host;
  },
  steps: async ({ host, client, project }) => {
    // Claude asks before writing, so its request has to reach Codex's conversation; by default it
    // runs fully open and would not ask.
    await client.call('agents.configure', { agent: 'claude-code', values: { defaultPermissionMode: 'default' } });
    const agents = (await client.call('agents.list')).agents as { id: string; available: boolean; models: { id: string }[] }[];
    const codexModel = agents.find(agent => agent.id === 'codex')?.models[0]?.id;
    const piModel = process.env.E2E_PI_MODEL ?? agents.find(agent => agent.id === 'pi' && agent.available)?.models[0]?.id;

    step('Codex 把任务委派给 Claude（子代理）');
    const delegated = await turn(client, {
      create: { agent: 'codex', kind: 'project', cwd: project, model: codexModel, effort: CODEX_EFFORT },
      text: [
        'Use the delegate_task tool from the orzen MCP server with agent "claude-code", model "haiku" and the prompt',
        '"Reply with only the word DELEGATED-OK". Then reply with only the word the subagent returned.'
      ].join(' ')
    }, { label: '委派这一轮', timeoutMs: 300_000 });
    const conversationId = delegated.conversationId;
    assert.match(delegated.answer, /DELEGATED-OK/);
    const [child] = host.store.children(conversationId);
    assert.equal(child?.agent, 'claude-code');
    assert.deepEqual(host.store.latestTurn(child!.id)?.from, { kind: 'agent', conversationId });
    console.log(`  子对话 ${child!.id} 在 ${child!.agent} 上运行，Codex 的回答：${delegated.answer}`);

    step('Codex 委派 Claude 写文件，Claude 的权限请求在 Codex 的对话里确认');
    const asking = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: [
        'Use the delegate_task tool from the orzen MCP server with agent "claude-code", model "haiku" and the prompt',
        '"Use the Write tool to create delegated.txt in the current directory containing exactly the word yes. Then reply DONE."',
        'Then reply with only the word the subagent returned.'
      ].join(' ')
    });
    const forwarded = await client.until(() => {
      const request = pendingRequest(client, 'permission');
      return request?.conversationId === conversationId && request.data.forwardedFrom && request;
    }, 'Codex 的对话里出现 Claude 的权限请求', 300_000);
    console.log(`  Codex 的对话里出现请求：${forwarded.data.tool}，来自 ${forwarded.data.forwardedFrom.agent} 的子对话`);
    await client.call('request.respond', { itemId: forwarded.id, answer: { decision: 'allow' } });
    await completes(client, asking.turnId, '委派写文件这一轮', { timeoutMs: 300_000 });
    assert.equal(readFileSync(join(project, 'delegated.txt'), 'utf8').trim(), 'yes');
    console.log(`  文件已由 Claude 写入，Codex 的回答：${assistantTexts(client, asking.turnId).join(' ')}`);

    if (piModel) {
      step(`Claude 把任务交给 Pi 上的 ${piModel}`);
      const claudeChat = await turn(client, {
        create: { agent: 'claude-code', kind: 'project', cwd: project, model: CLAUDE_MODEL },
        text: [
          `Use the delegate_task tool from the orzen MCP server with agent "pi", model "${piModel}" and the prompt`,
          '"Reply with only the word PI-OK". Then reply with only the word the subagent returned.'
        ].join(' ')
      }, { label: 'Claude 委派 Pi', timeoutMs: 300_000 });
      assert.match(claudeChat.answer, /PI-OK/);
      const piChild = host.store.children(claudeChat.conversationId)[0]!;
      assert.equal(piChild.agent, 'pi');
      console.log(`  子对话在 ${piChild.agent}（${host.store.latestTurn(piChild.id)?.model}）上运行，Claude 的回答：${assistantTexts(client, claudeChat.turnId).join(' ')}`);
    } else {
      console.log('\n  Pi 没有可用的模型，跳过 Pi 委派');
    }

    step('Claude 开一个 Codex 对话负责一件事，回答发回 Claude');
    const lead = await client.call('message.send', {
      requestId: randomUUID(), create: { agent: 'claude-code', kind: 'project', cwd: project, model: CLAUDE_MODEL },
      text: [
        'Use conversation_send from the orzen MCP server to start a new conversation in this project on agent "codex",',
        'with title "回声", role "echo" and the message "Reply with only the word TEAM-OK."',
        'After sending it, reply with only the word STARTED.'
      ].join(' ')
    });
    await client.call('conversation.watch', { id: lead.conversationId });
    await ended(client, lead.turnId, '启动 Codex 对话');
    const echo = host.store.conversations().find(entry => entry.title === '回声')!;
    assert.deepEqual([echo.agent, echo.parentId, (echo.ext.relay as { role?: string } | undefined)?.role], ['codex', null, 'echo']);
    const message = await client.until(() => host.store.recentTurns(lead.conversationId, 10).find(turn =>
      turn.from.kind === 'agent' && turn.input.text.includes('TEAM-OK')), 'Codex 对话的回答发回', 300_000);
    console.log(`  Claude 收到：${message.input.text}`);
    await client.until(() => finished(host.store.turn(message.id)?.status), 'Claude 处理回答', 300_000);

  }
});
