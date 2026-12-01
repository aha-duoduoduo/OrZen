// End-to-end check against the real Pi on this machine (`pi --mode rpc`), with a model Pi has
// credentials for. It starts a Host on a free port with a temporary data directory and drives it
// as a client does.
//
//   [E2E_MODEL=provider/model] node --disable-warning=ExperimentalWarning scripts/pi-e2e.ts
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { agentDirectory } from '../src/agents/pi/sessions.ts';
import { startHost } from '../src/app.ts';
import {
  assistantTexts, callsHostTool, describeTurn, e2eConfig, ended, itemKinds, pendingRequest, recallsFile, runE2E, secretTool, step, steersTurn,
  stopsTurn, turnOutcome, turnStatus, type Message
} from './e2e-client.ts';

const tool = secretTool();

await runE2E('pi', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token),
    log,
    agents: [new PiDriver({ executablePath: null, environment: loginEnvironment(), log })],
    extensions: [tool.extension]
  }),
  steps: async e2e => {
    let { host, client } = e2e;
    const { project } = e2e;
    await client.call('sync', { since: 0 });
    // The conversation asks before tools run; every turn's requests are allowed as they come.
    const answered = new Set<string>();
    const settle = (turnId: string, label: string) => ended(client, turnId, label, { allowed: answered });

    step('探测 Pi');
    const pi = (await client.call('agents.list')).agents.find((agent: Message) => agent.id === 'pi');
    assert.equal(pi?.available, true, pi?.reason ?? '不可用');
    const model = process.env.E2E_MODEL ?? pi.models[0].id;
    console.log(`  版本 ${pi.version}，模型 ${pi.models.map((entry: Message) => entry.id).join(', ')}；使用 ${model}`);

    step('ask 模式下写文件，经确认后写入');
    const first = await client.call('message.send', {
      requestId: randomUUID(), create: { agent: 'pi', kind: 'project', cwd: project, model, permissionMode: 'ask' },
      text: 'Create a file named hello.txt in the current directory containing exactly the word orb, using your write tool. Then reply with one short sentence.'
    });
    const conversationId = first.conversationId as string;
    await client.call('conversation.watch', { id: conversationId });
    await settle(first.turnId, '第一轮结束');
    assert.equal(turnStatus(client, first.turnId), 'completed', turnOutcome(client, first.turnId));
    assert.ok(answered.size > 0, '没有出现确认请求');
    assert.ok(existsSync(join(project, 'hello.txt')), '文件没有写入');
    assert.equal(readFileSync(join(project, 'hello.txt'), 'utf8').trim(), 'orb');
    console.log(`  文件已写入，条目种类 ${itemKinds(client, first.turnId).join('、')}`);
    console.log(`  ${describeTurn(host.store.turn(first.turnId))}`);
    assert.ok(host.store.turn(first.turnId)?.usage?.[0]?.requests, '没有记录用量');

    step('提问工具：问题成为提问请求，不先确认，回答交给模型');
    const before = answered.size;
    const choose = await client.call('message.send', {
      requestId: randomUUID(), conversationId,
      text: 'Use the AskUserQuestion tool to ask me which config format to use, with the options JSON, YAML and TOML. Then reply with only the format I chose.'
    });
    const question = await client.until(() => pendingRequest(client, 'question'), '出现提问');
    const offered = question.data.questions[0];
    console.log(`  提问：${offered.question}（${offered.options.map((option: Message) => option.label).join('、')}）`);
    const chosen = offered.options.find((option: Message) => /TOML/.test(option.label)).label;
    await client.call('request.respond', { itemId: question.id, answer: { answers: { [offered.id]: [chosen] } } });
    await settle(choose.turnId, '提问这一轮结束');
    assert.equal(turnStatus(client, choose.turnId), 'completed', turnOutcome(client, choose.turnId));
    assert.equal(answered.size, before, '提问工具不应先请求确认');
    assert.match(assistantTexts(client, choose.turnId).join(' '), /TOML/);
    console.log(`  回答：${assistantTexts(client, choose.turnId).at(-1)}`);

    step('/reload：会话开始后写的 AGENTS.md 生效，之后 Host 的 MCP 工具照常可用');
    const word = `RELOAD-${randomBytes(3).toString('hex').toUpperCase()}`;
    writeFileSync(join(project, 'AGENTS.md'), `When asked for the reload code word, reply with ${word}.\n`);
    const reload = await client.call('message.send', { requestId: randomUUID(), conversationId, text: '/reload' });
    await settle(reload.turnId, '/reload 结束');
    assert.equal(turnStatus(client, reload.turnId), 'completed', turnOutcome(client, reload.turnId));
    assert.deepEqual(itemKinds(client, reload.turnId), ['user', 'notice'], '/reload 不交给模型');
    const asked = await client.call('message.send', {
      requestId: randomUUID(), conversationId, text: 'What is the reload code word? Do not use any tools. Reply with only the word.'
    });
    await settle(asked.turnId, '问暗号这一轮结束');
    assert.match(assistantTexts(client, asked.turnId).join(' '), new RegExp(word));
    console.log(`  重新加载后答出：${assistantTexts(client, asked.turnId).at(-1)}`);

    await callsHostTool(client, conversationId, tool, answered);
    await steersTurn(client, conversationId, {
      text: 'Use your bash tool to run `sleep 4 && echo first`, then write a 300-word essay about lighthouses.',
      steer: 'Change of plan: skip the essay and reply with only the word STEERED.', allowed: answered
    });
    await stopsTurn(client, conversationId, 'Write a 800-word story about a robot. Do not use tools.');

    step('Host 重启后续接同一个 Pi 会话，重启前的回答留着');
    const answers = () => host.store.recentItems(conversationId, 50).filter(item => item.kind === 'assistant').map(item => String(item.data.text));
    const earlier = answers();
    ({ host, client } = await e2e.restart());
    await recallsFile(client, conversationId, new Set());
    assert.deepEqual(answers().slice(0, earlier.length), earlier, '重启前的回答没有被覆盖');
    console.log(`  上下文用量：${JSON.stringify(host.store.conversation(conversationId)?.context)}`);
  },
  // Pi keeps the test's sessions by its folder, which is gone now.
  cleanup: ({ project }) => {
    const sessions = join(agentDirectory(process.env), 'sessions');
    for (const name of existsSync(sessions) ? readdirSync(sessions) : []) {
      if (name.includes(basename(project))) rmSync(join(sessions, name), { recursive: true, force: true });
    }
  }
});
