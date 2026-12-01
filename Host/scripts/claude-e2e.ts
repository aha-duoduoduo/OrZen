// End-to-end check against the real Claude Code on this machine. It starts a Host on a free port
// with a temporary data directory, so a running Host is not touched, and drives it the way a client
// does. It uses the cheapest model and costs a few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/claude-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import {
  assistantTexts, callsHostTool, changed, describeTurn, e2eConfig, finished, itemKinds, itemNow, itemsOf, pendingRequest, recallsFile, runE2E,
  secretTool, step, steersTurn, stopsTurn, streamingStarted, turnOutcome, turnStatus, type Message
} from './e2e-client.ts';

const MODEL = process.env.E2E_MODEL ?? 'haiku';
const tool = secretTool();

await runE2E('claude', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token),
    log,
    agents: [new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: loginEnvironment(), log })],
    extensions: [tool.extension, automation({ afterRestartMs: 0 })]
  }),
  steps: async e2e => {
    let { host, client } = e2e;
    const { project } = e2e;
    await client.call('sync', { since: 0 });

    step('探测 Claude Code');
    const { agents } = await client.call('agents.list');
    const claude = agents.find((agent: Message) => agent.id === 'claude-code');
    assert.equal(claude?.available, true, claude?.reason ?? '不可用');
    console.log(`  版本 ${claude.version}，模型 ${claude.models.map((model: Message) => model.id).join(', ')}，命令 ${claude.commands.length} 个`);

    step('写文件需要权限，允许后写入');
    const first = await client.call('message.send', {
      requestId: randomUUID(),
      create: { agent: 'claude-code', kind: 'project', cwd: project, model: MODEL, permissionMode: 'default' },
      text: 'Use the Write tool to create hello.txt in the current directory containing exactly the word orb. Then reply with one short sentence.'
    });
    const conversationId = first.conversationId as string;
    await client.call('conversation.watch', { id: conversationId });
    const permission = await client.until(() => pendingRequest(client, 'permission'), '权限请求');
    assert.equal(permission.data.action, 'file_change');
    console.log(`  权限请求：${permission.data.tool}（${permission.data.action}）`);
    await client.call('request.respond', { itemId: permission.id, answer: { decision: 'allow' } });
    await client.until(() => turnStatus(client, first.turnId) === 'completed', '第一轮完成');
    assert.equal(readFileSync(join(project, 'hello.txt'), 'utf8').trim(), 'orb');
    assert.ok(itemKinds(client, first.turnId).includes('file_change'), `条目种类：${itemKinds(client, first.turnId)}`);
    console.log(`  文件已写入，条目种类 ${itemKinds(client, first.turnId).join('、')}`);
    console.log(`  ${describeTurn(host.store.turn(first.turnId))}`);
    const recorded = host.store.turn(first.turnId)!;
    assert.ok(recorded.usage?.length && recorded.nativeTurnId && recorded.agentVersion, '轮次缺少用量、原生编号或版本');

    step('AskUserQuestion 由用户回答');
    const asked = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: 'Use the AskUserQuestion tool to ask me to pick a color, with options red and blue. After I answer, reply with only the color I picked.'
    });
    const question = await client.until(() => pendingRequest(client, 'question'), '提问');
    await client.call('request.respond', { itemId: question.id, answer: { answers: { [question.data.questions[0].id]: ['blue'] } } });
    await client.until(() => turnStatus(client, asked.turnId) === 'completed', '提问这一轮完成');
    assert.match(assistantTexts(client, asked.turnId).join(' ').toLowerCase(), /blue/);
    console.log(`  回答：${assistantTexts(client, asked.turnId).at(-1)}`);

    await callsHostTool(client, conversationId, tool);
    await steersTurn(client, conversationId, {
      text: 'Write a detailed 600-word essay about the history of lighthouses. Do not use any tools.', steer: 'Stop the essay. Reply with only the word STEERED.'
    });

    step('子代理运行时插话：子代理转到后台继续，之后报告');
    const delegated = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: 'Use the Agent tool (subagent_type "general-purpose", not in the background) with this prompt: "Use the Bash tool in the foreground '
        + 'to run exactly: python3 -c \\"import time; time.sleep(20); print(\'AGENT\' + \'-DONE\')\\" then reply with only what it printed." '
        + 'When the agent replies, reply with only what it said.'
    });
    const command = await client.until(() => pendingRequest(client, 'permission'), '子代理运行命令的权限请求');
    await client.call('request.respond', { itemId: command.id, answer: { decision: 'allow' } });
    const agent = await client.until(() => itemsOf(client, delegated.turnId, 'subagent').find(item => item.status === 'running'), '子代理在运行');
    await client.until(() => changed(client, 'items').some(item => item.parentId === agent.id && item.kind === 'command'), '子代理的命令开始运行');
    const aside = await client.call('message.send', {
      requestId: randomUUID(), conversationId, delivery: 'steer', text: 'While the agent works: reply with only the word ASIDE.'
    });
    assert.equal(aside.delivery, 'steered');
    await client.until(() => finished(turnStatus(client, delegated.turnId)), '插话这一轮结束');
    assert.equal(turnStatus(client, delegated.turnId), 'completed', turnOutcome(client, delegated.turnId));
    assert.match(assistantTexts(client, delegated.turnId).join(' '), /ASIDE/);
    assert.equal(itemNow(client, agent.id)?.status, 'running', `子代理没有在后台继续：${JSON.stringify(itemNow(client, agent.id)?.data.output)}`);
    const report = await client.until(() => itemNow(client, agent.id)?.status !== 'running' && itemNow(client, agent.id), '子代理报告');
    assert.equal(report.status, 'completed');
    assert.match(String(report.data.output), /AGENT-DONE/);
    // Claude Code goes on with the report by itself; that turn ends before the next step.
    const followed = await client.until(() => {
      const turn = host.store.latestTurn(conversationId);
      return turn && turn.id !== delegated.turnId && finished(turn.status) && turn;
    }, '收到报告后的一轮结束');
    console.log(`  插话的回答：${assistantTexts(client, delegated.turnId).at(-1)}；子代理报告：${String(report.data.output).slice(0, 60)}；之后 Claude 说：${
      assistantTexts(client, followed.id).at(-1)?.slice(0, 60)}`);

    step('思考过程带文字');
    const thought = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: 'A train leaves at 9:47 and the trip takes 2 h 38 min, plus a 19 min stop. Think it through step by step, then reply with only the arrival time.'
    });
    await client.until(() => finished(turnStatus(client, thought.turnId)), '这一轮结束');
    const reasoning = itemsOf(client, thought.turnId, 'reasoning').map(item => String(item.data.text ?? '').trim());
    assert.ok(reasoning.some(Boolean), `思考没有文字：${JSON.stringify(reasoning)}`);
    console.log(`  ${reasoning.length} 段思考，第一段：${reasoning.find(Boolean)?.slice(0, 80)}`);

    const stopped = await stopsTurn(client, conversationId, 'Write a 800-word story about a robot. Do not use tools.');
    assert.deepEqual(host.store.turn(stopped)?.stoppedBy, { kind: 'user', client: 'e2e' });

    step('运行中 Host 重启，重启后自动继续');
    const cut = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: 'Write a 300-word poem about the sea. Do not use tools. End it with the line THE END.'
    });
    await client.until(() => streamingStarted(client, cut.turnId), '诗开始输出');
    ({ host, client } = await e2e.restart());
    await client.call('conversation.watch', { id: conversationId });
    assert.equal(host.store.turn(cut.turnId)?.failure?.class, 'host_restart');
    const continued = await client.until(() => {
      const turn = host.store.latestTurn(conversationId);
      return turn && turn.id !== cut.turnId && finished(turn.status) && turn;
    }, '自动继续的一轮结束');
    assert.equal(continued.status, 'completed', continued.failure?.message);
    assert.deepEqual(continued.from, { kind: 'extension', name: 'automation' });
    console.log(`  automation 发送了继续，结尾：${assistantTexts(client, continued.id).at(-1)?.slice(-60)}`);

    step('重启后续接同一个原生会话');
    console.log(`  ${describeTurn(host.store.turn(await recallsFile(client, conversationId)))}`);
    console.log(`  上下文用量：${JSON.stringify(host.store.conversation(conversationId)?.context)}`);
  }
});
