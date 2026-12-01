// End-to-end check of the ACP adapter against a real ACP agent. The agent is given as a command:
//
//   ACP_COMMAND=node ACP_ARGS='["/path/to/agent.js"]' ACP_ENV='{"KEY": "value"}' \
//     node --disable-warning=ExperimentalWarning scripts/acp-e2e.ts
//
// or ACP_AGENT=antigravity for Antigravity as main.ts makes it, which also answers a question it asks.
//
// It starts a Host on a free port with a temporary data directory and drives it as a client does.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import type { AcpAgentConfig } from '../src/agents/acp/session.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import {
  assistantTexts, callsHostTool, describeTurn, e2eConfig, ended, finished, itemKinds, recallsFile, runE2E, secretTool, step,
  pendingRequest, streamingStarted, turnOutcome, turnStatus, type Message
} from './e2e-client.ts';

async function agent(): Promise<AcpAgentConfig> {
  if (process.env.ACP_AGENT === 'antigravity') {
    const found = await antigravityAgent(loginEnvironment(), { dataDirectory: mkdtempSync(join(tmpdir(), 'orzen-agy-e2e-')), log: () => undefined });
    if (!found) throw new Error('这台主机没有 agy');
    return found;
  }
  const command = process.env.ACP_COMMAND;
  if (!command) throw new Error('需要 ACP_COMMAND 或 ACP_AGENT');
  return {
    id: agentId, name: process.env.ACP_NAME ?? 'ACP Agent', command,
    args: JSON.parse(process.env.ACP_ARGS ?? '[]') as string[],
    env: JSON.parse(process.env.ACP_ENV ?? '{}') as Record<string, string>
  };
}
const agentConfig = await agent();

const agentId = agentConfig.id;
const tool = secretTool();

await runE2E('acp', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token, { acpAgents: [agentConfig] }),
    log,
    agents: [new AcpDriver(agentConfig, { environment: loginEnvironment(), hostVersion: hostVersion(), log })],
    extensions: [tool.extension]
  }),
  steps: async e2e => {
    let { host, client } = e2e;
    const { project } = e2e;
    await client.call('sync', { since: 0 });

    step('探测 Agent');
    const before = (await client.call('agents.list')).agents.find((agent: Message) => agent.id === agentId);
    assert.equal(before?.available, true, before?.reason ?? '不可用');
    console.log(`  版本 ${before.version}`);

    step('写文件：需要权限时允许');
    const first = await client.call('message.send', {
      requestId: randomUUID(),
      create: { agent: agentId, kind: 'project', cwd: project, model: process.env.ACP_MODEL ?? null, permissionMode: process.env.ACP_MODE ?? null },
      text: 'Create a file named hello.txt in the current directory containing exactly the word orb. Then reply with one short sentence.'
    });
    const conversationId = first.conversationId as string;
    await client.call('conversation.watch', { id: conversationId });
    const answered = new Set<string>();
    await ended(client, first.turnId, '第一轮结束', { allowed: answered });
    assert.equal(turnStatus(client, first.turnId), 'completed', turnOutcome(client, first.turnId));
    assert.ok(existsSync(join(project, 'hello.txt')), '文件没有写入');
    assert.equal(readFileSync(join(project, 'hello.txt'), 'utf8').trim(), 'orb');
    console.log(`  文件已写入，条目种类 ${itemKinds(client, first.turnId).join('、')}`);
    console.log(`  ${describeTurn(host.store.turn(first.turnId))}`);

    await callsHostTool(client, conversationId, tool, answered);

    if (agentConfig.flavor?.asks) {
      step('Agent 提问，按选项回答');
      const asking = await client.call('message.send', {
        requestId: randomUUID(), conversationId,
        text: 'I want to pick a color for a test page. Ask me a multiple-choice question with the options red and blue, wait for my choice, then reply with only the chosen color. Do not run any commands.'
      });
      const question = await client.until(() => pendingRequest(client, 'question'), '提问出现', 180_000);
      const asked = question.data.questions[0];
      console.log(`  问题：${asked.question}；选项：${asked.options.map((option: { label: string }) => option.label).join('、')}；作为下一条消息回答：${Boolean(question.data.asMessage)}`);
      await ended(client, asking.turnId, '提问这一轮结束', { allowed: answered });
      const blue = asked.options.find((option: { label: string }) => /blue|蓝/i.test(option.label)) ?? asked.options.at(-1);
      await client.call('request.respond', { itemId: question.id, answer: { answers: { [asked.id]: [blue.label] } } });
      const lastAnswer = () => String(host.store.recentItems(conversationId, 5).filter(item => item.kind === 'assistant' && item.status === 'completed').at(-1)?.data.text ?? '');
      await client.until(() => /^\W*(blue|蓝色?)\W*$/i.test(lastAnswer()), '按回答继续', 180_000);
      console.log(`  回答之后：${lastAnswer().slice(0, 80)}`);
    }

    step('运行中插话（Agent 不支持时跳过）');
    const long = await client.call('message.send', {
      requestId: randomUUID(), conversationId, text: 'Write a detailed 600-word essay about the history of lighthouses. Do not use any tools.'
    });
    await client.until(() => streamingStarted(client, long.turnId), '长回答开始输出');
    const steer = await client.call('message.send', {
      requestId: randomUUID(), conversationId, delivery: 'steer', text: 'Stop the essay. Reply with only the word STEERED.'
    }).catch(error => {
      if (error.code !== 'unsupported') throw error;
      return null;
    });
    if (!steer) {
      console.log('  Agent 不支持插话，跳过');
      await client.call('turn.interrupt', { conversationId });
    }
    await client.until(() => ['completed', 'failed', 'interrupted'].includes(turnStatus(client, long.turnId) ?? ''), '这一轮结束');
    if (steer) {
      assert.equal(steer.delivery, 'steered');
      assert.equal(turnStatus(client, long.turnId), 'completed', turnOutcome(client, long.turnId));
      assert.match(assistantTexts(client, long.turnId).join(' '), /STEERED/);
      console.log(`  这一轮正常完成，最后的回答：${assistantTexts(client, long.turnId).at(-1)?.slice(0, 80)}`);
    }

    step('运行中发送的消息排队，上一轮结束后运行');
    const running = await client.call('message.send', {
      requestId: randomUUID(), conversationId, text: 'Count from 1 to 20, one number per line. Do not use tools.'
    });
    const queued = await client.call('message.send', {
      requestId: randomUUID(), conversationId, delivery: 'queue', text: 'Reply with only the word QUEUED.'
    });
    assert.equal(queued.delivery, 'queued');
    await client.until(() => turnStatus(client, queued.turnId) === 'completed', '排队的一轮完成');
    assert.equal(turnStatus(client, running.turnId), 'completed', turnOutcome(client, running.turnId));
    assert.match(assistantTexts(client, queued.turnId).join(' '), /QUEUED/);
    console.log(`  排队的回答：${assistantTexts(client, queued.turnId).at(-1)}`);

    step('停止正在运行的一轮');
    const stopped = await client.call('message.send', {
      requestId: randomUUID(), conversationId, text: 'Write a 2500-word story about a robot, in many short paragraphs. Do not use tools.'
    });
    // Some agents send their text only at the end; stop after a few seconds either way.
    const startedAt = Date.now();
    await client.until(() => streamingStarted(client, stopped.turnId) || Date.now() - startedAt > 4_000, '故事开始');
    await client.call('turn.interrupt', { conversationId });
    await client.until(() => finished(turnStatus(client, stopped.turnId)), '这一轮结束');
    assert.equal(turnStatus(client, stopped.turnId), 'interrupted', turnOutcome(client, stopped.turnId));
    console.log('  已停止');

    const after = (await client.call('agents.list')).agents.find((agent: Message) => agent.id === agentId);
    console.log(`  会话报告的模型 ${after.models.length} 个，模式 ${after.permissionModes.map((mode: { id: string }) => mode.id).join(', ') || '无'}，命令 ${after.commands.length} 个`);

    step('Host 重启后续接原生会话');
    ({ host, client } = await e2e.restart());
    await recallsFile(client, conversationId);
    console.log(`  上下文用量：${JSON.stringify(host.store.conversation(conversationId)?.context)}`);
  }
});
