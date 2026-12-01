// With the real Claude Code: a turn that ends
// while a background command runs, or with a wake-up Claude set for itself (CronCreate), is marked
// as going on by itself (`continues: "background"` or `"wakeup"`), it reads so until the turn Claude starts once
// the command is done or the wake-up is due (a list shows it waiting throughout), and that turn
// ends waiting for the user; the turn a wake-up starts is marked as one (`Turn.wakeup`). Uses Haiku.
//
//   node --disable-warning=ExperimentalWarning scripts/continues-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { e2eConfig, finished, runE2E, step } from './e2e-client.ts';

await runE2E('continues', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log,
    agents: [new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: loginEnvironment(), log })], extensions: []
  }),
  steps: async ({ host, client, project }) => {
    /// A turn that leaves something to wake Claude marks the conversation as going on by itself, so
    /// until the turn Claude starts then (a list shows it waiting throughout), which ends with nothing left.
    const goesOn = async (what: string, going: string, text: string, wait: number) => {
      step(`Claude Code：${what}`);
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: 'claude-code', kind: 'project', cwd: project, model: 'haiku' }, text
      });
      const conversationId = sent.conversationId as string;
      const status = (turnId: string) => host.store.turn(turnId)?.status;
      await client.until(() => finished(status(sent.turnId)), '第一轮', 300_000);
      const first = host.store.conversation(conversationId)!;
      console.log(`  第一轮 ${status(sent.turnId)}，continues = ${first.continues}`);
      assert.equal(first.continues, going);
      // How the list sees it until Claude starts its own turn: status and what it goes on with.
      const seen: string[] = [];
      const look = () => {
        const now = host.store.conversation(conversationId)!;
        const state = `${now.status}/${now.continues ?? '-'}`;
        if (seen.at(-1) !== state) seen.push(state);
      };
      const sample = setInterval(look, 100);
      const woken = await client.until(() => host.store.conversationTurns(conversationId)
        .find(turn => turn.from.kind === 'agent' && turn.from.conversationId === conversationId), 'Claude 自己开始的一轮', wait)
        .finally(() => { clearInterval(sample); look(); });
      console.log(`  到它自己开始的一轮之前：${seen.join(' → ')}`);
      assert.deepEqual(seen, [`idle/${going}`, 'running/-']);
      // The wake-up firing is marked as one, so the Live Activity leaves it out; work done in the background is not.
      assert.equal(woken.wakeup, going === 'wakeup' ? true : undefined);
      await client.until(() => finished(status(woken.id)), '自己开始的一轮结束', 180_000);
      const last = host.store.conversation(conversationId)!;
      console.log(`  自己开始的一轮 ${status(woken.id)}，continues = ${last.continues}`);
      assert.equal(last.continues, null);
    };
    await goesOn('等后台命令的一轮', 'background',
      'Use the Bash tool with run_in_background set to true to run `sleep 15 && echo finished`. Do not wait for it. Reply with only STARTED.', 180_000);
    // Two minutes on, in local time: a one-shot wake-up fires on its minute, not early.
    const due = new Date(Date.now() + 2 * 60_000);
    const cron = `${due.getMinutes()} ${due.getHours()} ${due.getDate()} ${due.getMonth() + 1} *`;
    await goesOn('给自己约了唤醒的一轮', 'wakeup',
      `Use the CronCreate tool with cron "${cron}", recurring false and prompt "Reply with only WOKEN." Then reply with only SCHEDULED.`, 240_000);
  }
});
