// With the real Pi on made-up commands: what background commands say while the agent works comes
// with its next tool result, a command the agent killed brings no message of its own, and at most
// one message follows the run; follow-ups the agent set that come due while it works wait for it
// and come together in one message.
//
//   [E2E_MODEL=provider/model] node --disable-warning=ExperimentalWarning scripts/notes-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { e2eConfig, finished, runE2E, step, type Client, type E2E } from './e2e-client.ts';

const MODEL = process.env.E2E_MODEL ?? 'newapi/deepseek-v4-flash';
const login = loginEnvironment();

/// A run with a Host of its own, with these limits for the bash extension.
const withLimits = (limits: Record<string, number>, steps: (e2e: E2E) => Promise<void>) => runE2E('notes', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log,
    agents: [new PiDriver({ executablePath: null, environment: async () => ({ ...await login(), ORZEN_PI_BASH_LIMITS: JSON.stringify(limits) }), log })],
    extensions: [automation({ followUpRecheckMs: 1_000 })]
  }),
  steps
});

/// A new conversation in the run's project with this message.
async function send(client: Client, project: string, text: string): Promise<{ conversationId: string; turnId: string }> {
  const sent = await client.call('message.send', { requestId: randomUUID(), create: { agent: 'pi', kind: 'project', cwd: project, model: MODEL }, text });
  return { conversationId: sent.conversationId as string, turnId: sent.turnId as string };
}

if (await withLimits({ moveAfterMs: 3_000, firstCheckMs: 600_000, pollMs: 1_000, gatherMs: 2_000 }, async ({ host, client, project }) => {
  step('一轮工作中后台命令结束、被模型结束：随下一个工具结果送到，不另发消息');
  const first = await send(client, project, [
    'Do these steps in order, each in its own bash call, without waiting for or checking on anything in between:',
    '1. python3 -c "import time; time.sleep(7); print(\'A-DONE\')"',
    '2. python3 -c "import time; print(\'B-START\', flush=True); time.sleep(600)"',
    '3. Stop the command of step 2 with the kill command its result names.',
    '4. python3 -c "import time; time.sleep(4); print(\'C-DONE\')"',
    '5. sleep 6; ls /',
    'Then reply with only FINISHED.'
  ].join('\n'));
  const conversation = first.conversationId;
  await client.until(() => finished(host.store.turn(first.turnId)?.status), '第一轮', 240_000);
  // What ends after the run, if anything, comes in one message; give it time to.
  await new Promise(resolve => setTimeout(resolve, 15_000));
  await client.until(() => host.store.conversation(conversation)?.status === 'idle', '回到空闲', 120_000);
  const items = host.store.recentItems(conversation, 400);
  const attached = items.filter(item => item.kind === 'command' && String(item.data.output ?? '').includes('[Background commands, since your last step]'));
  const wakes = items.filter(item => item.kind === 'notice' && String(item.nativeId).includes(':background:'));
  const turns = host.store.conversationTurns(conversation);
  console.log(`  附在工具结果里 ${attached.length} 次，另发的消息 ${wakes.length} 条：${wakes.map(item => item.data.text).join(' | ')}`);
  console.log(`  共 ${turns.length} 轮：${turns.map(turn => `${turn.from.kind}/${turn.status}`).join(', ')}`);
  assert.ok(attached.length >= 1, '一轮里结束的命令随工具结果送到');
  assert.ok(wakes.length <= 1, '一轮之后最多另发一条');
  assert.ok(wakes.every(item => !String(item.data.text).includes('B-START') && !String(item.data.text).includes("print('B-START'")), '模型自己结束的命令不另发消息');
  assert.ok(turns.length <= 2);
  console.log('  通过');
})) {
  await withLimits({ moveAfterMs: 300_000, firstCheckMs: 600_000, pollMs: 1_000 }, async ({ host, client, project }) => {
    step('工作中到期的提醒：等这一轮结束，合并成一条');
    const first = await send(client, project, [
      'Call the schedule_followup tool twice: minutes 1 with text "check A", then minutes 1 with text "check B".',
      'Then run python3 -c "import time; time.sleep(85)" with bash in the foreground, and reply with only DONE.',
      'When a reminder comes later, reply with only SEEN.'
    ].join(' '));
    const conversation = first.conversationId;
    await client.until(() => finished(host.store.turn(first.turnId)?.status), '第一轮', 300_000);
    await client.until(() => host.store.conversationTurns(conversation).length >= 2 && host.store.conversation(conversation)?.status === 'idle', '提醒那一轮', 120_000);
    await new Promise(resolve => setTimeout(resolve, 5_000));
    const turns = host.store.conversationTurns(conversation);
    const reminder = host.store.recentItems(conversation, 200).filter(item => item.kind === 'user').map(item => String(item.data.text)).at(-1) ?? '';
    console.log(`  共 ${turns.length} 轮；提醒：${reminder.replace(/\n/g, ' / ')}`);
    assert.equal(turns.length, 2, '两个提醒只来一轮');
    assert.match(reminder, /^你约的提醒到时间时你还在工作，现在一并送达：\n- check A\n- check B$/);
    console.log('  通过');
  });
}
