import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { PiSession } from '../src/agents/pi/session.ts';
import type { AgentEvent } from '../src/contracts/agents.ts';
import { temporaryDirectory, testHost } from './helpers.ts';

function compactionPi(folder: string): string {
  const script = join(folder, 'pi.mjs');
  writeFileSync(script, `
import { existsSync, watchFile } from 'node:fs';
const write = record => process.stdout.write(JSON.stringify(record) + '\\n');
let compacting = false;
let compactId = null;
let finishCompact = null;
let cancelCompact = null;
let buffer = '';

process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const command = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    const ok = (data = null) => write({ id: command.id, type: 'response', command: command.type, success: true, data });
    const fail = error => write({ id: command.id, type: 'response', command: command.type, success: false, error });
    switch (command.type) {
      case 'get_state': ok({ model: { provider: 'deepseek', id: 'deepseek-flash' } }); break;
      case 'get_fork_messages': ok({ messages: [] }); break;
      case 'get_session_stats': ok({ contextUsage: { tokens: 500, contextWindow: 128000 } }); break;
      case 'clear_queue': ok({ steering: [], followUp: [] }); break;
      case 'compact': {
        const mode = command.customInstructions || '';
        if (mode === 'too-short') {
          fail('Nothing to compact');
          break;
        }
        if (mode === 'crash') {
          write({ type: 'compaction_start', reason: 'manual' });
          setTimeout(() => process.exit(1), 20);
          break;
        }
        compacting = true;
        compactId = command.id;
        write({ type: 'compaction_start', reason: 'manual' });
        const gate = mode.startsWith('gate:') ? mode.slice(5) : null;
        let done = false;
        finishCompact = () => {
          if (done) return;
          done = true;
          compacting = false;
          write({ type: 'compaction_end', reason: 'manual', result: { summary: 'ok' }, aborted: false, willRetry: false });
          write({ id: compactId, type: 'response', command: 'compact', success: true, data: { summary: 'ok' } });
        };
        cancelCompact = () => {
          if (done) return;
          done = true;
          compacting = false;
          write({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
          write({ id: compactId, type: 'response', command: 'compact', success: false, error: 'Compaction cancelled' });
        };
        if (gate) {
          if (existsSync(gate)) finishCompact();
          else watchFile(gate, { interval: 10 }, () => { if (existsSync(gate)) finishCompact(); });
        }
        break;
      }
      case 'abort':
        if (compacting && cancelCompact) cancelCompact();
        ok();
        break;
      case 'prompt':
        if (compacting) {
          fail('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.');
          break;
        }
        ok({ disposition: 'started' });
        write({ type: 'agent_start' });
        write({ type: 'message_start', message: { role: 'assistant', content: [] } });
        write({ type: 'message_end', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'stop', content: [{ type: 'text', text: '答：' + command.message }] } });
        write({ type: 'agent_settled', aborted: false });
        break;
      case 'steer':
        ok({ disposition: 'queued' });
        break;
      default:
        fail('unknown');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
  const executable = join(folder, 'pi');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(executable, 0o755);
  return executable;
}

async function openPi(folder: string, events: AgentEvent[]) {
  return PiSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: folder, model: null, effort: null, fast: false,
    permissionMode: 'full-access', instructions: null, mcpServers: [], attachmentDirectory: folder
  }, event => events.push(event), {
    executable: compactionPi(folder),
    environment: async () => process.env,
    log: () => undefined
  });
}

const realSetTimeout = globalThis.setTimeout;

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise<void>(resolve => realSetTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

// 2026-12-20 incident: a Pi compaction taking over 60s tripped the shared RPC timeout, reported
// "Pi 没有压缩：Pi 没有响应", ended the turn early, and sent the next queued prompt into Pi while
// Pi was still compacting.
test('Pi manual compaction past 60s waits for Pi, delivers messages sent during and after compaction, and never misreports failure', async t => {
  const folder = temporaryDirectory();
  const events: AgentEvent[] = [];
  const session = await openPi(folder.path, events);
  try {
    const gate = join(folder.path, 'done');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sending = session.send({ messageId: 'm1', text: `/compact gate:${gate}`, context: [], attachments: [] });
    await waitUntil(() => events.some(event => event.type === 'item' && event.kind === 'compaction' && event.status === 'running'));
    // Past the 60s default RPC timeout: compaction is still running and must not time out.
    t.mock.timers.tick(65_000);
    await new Promise<void>(resolve => realSetTimeout(resolve, 30));
    assert.equal(events.some(event => event.type === 'turnEnded'), false, '超过 60 秒不能提前结束这一轮');
    assert.equal(events.some(event => event.type === 'item' && event.kind === 'notice'), false, '不能误报没有压缩');

    // A message arriving during compaction waits until compaction finishes, then gets answered.
    const steered = session.steer({ messageId: 'm2', text: '压缩期间发来的消息', context: [], attachments: [] });
    writeFileSync(gate, 'go');
    await Promise.all([sending, steered]);
    await waitUntil(() => events.some(event => event.type === 'turnEnded'));
    const assistant = events.find(event => event.type === 'item' && event.kind === 'assistant');
    assert.ok(assistant && assistant.type === 'item' && assistant.data.text === '答：压缩期间发来的消息');

    // A queued message sent right after the compaction turn ends succeeds cleanly too.
    const endedBefore = events.filter(event => event.type === 'turnEnded').length;
    await session.send({ messageId: 'm3', text: '排在后面的消息', context: [], attachments: [] });
    await waitUntil(() => events.filter(event => event.type === 'turnEnded').length > endedBefore);
    assert.ok(events.some(event => event.type === 'item' && event.kind === 'assistant' && event.data.text === '答：排在后面的消息'));
  } finally {
    t.mock.timers.reset();
    await session.close();
    folder.remove();
  }
});

test('Pi manual compaction can be stopped, reports genuine refusal on a short session, and ends when Pi exits', async () => {
  const folder = temporaryDirectory();
  const events: AgentEvent[] = [];
  const session = await openPi(folder.path, events);
  try {
    // 1. User stops an ongoing manual compaction.
    const stopping = session.send({ messageId: 'm1', text: `/compact gate:${join(folder.path, 'never')}`, context: [], attachments: [] });
    await waitUntil(() => events.some(event => event.type === 'item' && event.kind === 'compaction' && event.status === 'running'));
    await session.interrupt();
    await stopping;
    await waitUntil(() => events.some(event => event.type === 'turnEnded'));
    const stopped = events.find(event => event.type === 'turnEnded');
    assert.equal(stopped?.type === 'turnEnded' && stopped.status, 'interrupted');
    assert.equal(events.some(event => event.type === 'item' && event.kind === 'notice'), false, '手动停止不误报没有压缩');

    // 2. Pi genuinely declines compaction on a short session.
    events.length = 0;
    await session.send({ messageId: 'm2', text: '/compact too-short', context: [], attachments: [] });
    await waitUntil(() => events.some(event => event.type === 'turnEnded'));
    const refused = events.find(event => event.type === 'item' && event.kind === 'notice');
    assert.ok(refused && refused.type === 'item' && /Pi 没有压缩：Nothing to compact/.test(String(refused.data.text)));
    assert.equal(events.find(event => event.type === 'turnEnded')?.type === 'turnEnded' && (events.find(event => event.type === 'turnEnded') as any).status, 'completed');

    // 3. Pi process exits while compacting.
    events.length = 0;
    await session.send({ messageId: 'm3', text: '/compact crash', context: [], attachments: [] });
    await waitUntil(() => events.some(event => event.type === 'ended'));
    assert.ok(events.some(event => event.type === 'turnEnded' && event.status === 'failed'));
    assert.equal(events.some(event => event.type === 'item' && event.kind === 'notice'), false);
  } finally {
    await session.close();
    folder.remove();
  }
});

test('through the Host, a queued message sent right after a >60s /compact waits for compaction to finish and succeeds', async t => {
  const folder = temporaryDirectory();
  const executable = compactionPi(folder.path);
  const host = await testHost(join(folder.path, 'data'), [
    new PiDriver({ executablePath: executable, environment: async () => process.env, log: () => undefined })
  ]);
  try {
    const user = { kind: 'user', client: 'Mac' } as const;
    const gate = join(folder.path, 'host-done');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const compact = await host.service.send({
      requestId: 'req-compact', from: user, create: { agent: 'pi', kind: 'project', cwd: folder.path },
      text: `/compact gate:${gate}`
    });
    const queued = await host.service.send({
      requestId: 'req-queued', from: user, conversationId: compact.conversationId,
      text: '等压缩完再跑的任务', delivery: 'queue'
    });
    assert.equal(queued.delivery, 'queued');

    // Advance past both HAND_OVER_MS (45s) and the default RPC timeout (60s).
    t.mock.timers.tick(65_000);
    await new Promise<void>(resolve => realSetTimeout(resolve, 30));
    assert.equal(host.store.turn(compact.turnId)?.status, 'running');
    assert.equal(host.store.turn(queued.turnId)?.status, 'queued');

    writeFileSync(gate, 'go');
    await waitUntil(() => host.store.turn(queued.turnId)?.status === 'completed');
    assert.equal(host.store.turn(compact.turnId)?.status, 'completed');
    const items = host.store.conversationItems(compact.conversationId);
    assert.equal(items.some(item => item.kind === 'notice' && /Pi 没有压缩/.test(String(item.data.text))), false);
    assert.ok(items.some(item => item.kind === 'assistant' && item.data.text === '答：等压缩完再跑的任务'));
  } finally {
    t.mock.timers.reset();
    await host.close();
    folder.remove();
  }
});
