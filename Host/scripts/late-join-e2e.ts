// End-to-end check of a message that joins a turn as its last answer is written, against the real
// agent on this machine: it is answered in the turn it joined, and the agent begins no turn of its
// own for it. The message is sent from inside the Host the moment the agent hands over its answer,
// or a few milliseconds after, as its run ends: Claude Code's result, Codex's turn/completed, Pi's
// agent_settled. Made-up conversations only.
//
//   LATE_AGENT=claude-code|codex|pi node --disable-warning=ExperimentalWarning scripts/late-join-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import type { AgentDriver, AgentEvent } from '../src/contracts/agents.ts';
import type { Extension, HostApi, Log } from '../src/contracts/extensions.ts';
import type { Turn } from '../src/contracts/records.ts';
import { hostVersion } from '../src/server/version.ts';
import { assistantTexts, e2eConfig, runE2E, step, turnStatus } from './e2e-client.ts';

const AGENT = process.env.LATE_AGENT ?? 'claude-code';
const MODEL: Record<string, string | null> = { 'claude-code': 'haiku', codex: null, pi: null };
const ATTEMPTS = 16;
const STEP_MS = 3;

function driver(root: string, log: Log): AgentDriver {
  const environment = loginEnvironment();
  if (AGENT === 'claude-code') return new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log });
  if (AGENT === 'codex') return new CodexDriver({ executablePath: null, environment, hostVersion: hostVersion(), log });
  return new PiDriver({ executablePath: null, environment, log });
}

let api: HostApi;
const probe: Extension = { name: 'probe', setup(given) { api = given; } };
/// The conversation to send into when its agent hands over an answer, and what the send did.
let armed: { conversationId: string; text: string; delayMs: number } | null = null;
let joined: Promise<string> | null = null;

function watched(inner: AgentDriver): AgentDriver {
  const open = inner.open.bind(inner);
  inner.open = (options, listener) => open(options, (event: AgentEvent) => {
    listener(event);
    if (armed && event.type === 'item' && event.kind === 'assistant' && event.status === 'completed') {
      const { conversationId, text, delayMs } = armed;
      armed = null;
      joined = new Promise(resolve => setTimeout(resolve, delayMs))
        .then(() => api.send({ requestId: randomUUID(), conversationId, text, delivery: 'steer' }))
        .then(sent => sent.delivery, error => `失败：${(error as Error).message}`);
    }
  });
  return inner;
}

await runE2E('late-join', {
  start: async ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log, agents: [watched(driver(root, log))], extensions: [probe]
  }),
  steps: async ({ client, project, host, logs }) => {
    await client.call('sync', { since: 0 });
    const model = MODEL[AGENT];
    let conversationId: string | null = null;
    let late = 0;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      step(`第 ${attempt} 次：回答写完后 ${(attempt - 1) * STEP_MS} 毫秒加入消息`);
      const word = `W${attempt}${randomUUID().slice(0, 4).toUpperCase()}`;
      // Sent at once, or a little after: Claude Code's result follows its answer by 5 to 40 ms.
      armed = { conversationId: conversationId ?? '', text: `Now reply with the single word ${word}.`, delayMs: (attempt - 1) * STEP_MS };
      const sent = await client.call('message.send', {
        requestId: randomUUID(), text: 'Reply with the single word ALPHA.',
        ...(conversationId ? { conversationId } : { create: { agent: AGENT, kind: 'project', cwd: project, ...(model ? { model } : {}), permissionMode: 'bypassPermissions' } })
      });
      if (!conversationId) {
        conversationId = sent.conversationId as string;
        armed.conversationId = conversationId;
        await client.call('conversation.watch', { id: conversationId });
      }
      await client.until(() => joined, '加入消息', 120_000);
      const delivery = await joined!;
      joined = null;
      await client.until(() => ['completed', 'failed', 'interrupted'].includes(turnStatus(client, sent.turnId) ?? ''), '这一轮结束', 180_000);
      // A turn the agent began by itself would come right after.
      await new Promise(resolve => setTimeout(resolve, 8_000));
      await client.until(() => !host.store.runningTurn(conversationId!), '没有在运行的一轮', 180_000);
      const position = host.store.turn(sent.turnId as string)!.position;
      const turns: Turn[] = host.store.conversationTurns(conversationId!).filter(entry => entry.position > position);
      const continued = logs.filter(line => line.includes('.turn.continues')).length;
      const wasLate = continued > late;
      late = continued;
      const answers = assistantTexts(client, sent.turnId);
      console.log(`  加入：${delivery}；这一轮 ${turnStatus(client, sent.turnId)}，回答 ${answers.join(' / ')}；之后另起 ${turns.length} 轮${wasLate ? '；Agent 那一轮结束时消息还没被处理，这一轮接着回答它' : ''}`);
      // Too late to join: the message started a turn of its own, as it should.
      assert.ok(!delivery.startsWith('失败'), delivery);
      if (delivery !== 'steered') continue;
      assert.equal(turns.length, 0, '没有另起一轮');
      assert.match(answers.at(-1) ?? '', new RegExp(word), '加入的消息在同一轮里得到回答');
      if (wasLate) break;
    }
    assert.ok(late > 0, '没有碰上这一轮结束前一刻加入的时机');
  }
});
