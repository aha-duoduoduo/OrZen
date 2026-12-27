import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, test } from 'node:test';
import { alreadyRunningNote, BackgroundCommands, movedNote, type BackgroundLimits } from '../src/agents/background-commands.ts';
import type { CommandNote } from '../src/contracts/commands.ts';
import { NoteQueue } from '../src/agents/pi/extension/notes.ts';
import { waitFor } from './helpers.ts';

const SHELL = { shell: '/bin/sh', args: ['-c'] };
const LOADED_MS = 30_000;
let open: BackgroundCommands[] = [];

function commands(limits: Partial<BackgroundLimits> = {}) {
  const notes: CommandNote[] = [];
  const counts: number[] = [];
  const created = new BackgroundCommands({
    limits: { moveAfterMs: 150, firstCheckMs: 60_000, stopSilentMs: 600_000, pollMs: 20, ...limits },
    notify: note => notes.push(note), count: running => counts.push(running.length)
  });
  open.push(created);
  return { created, notes, counts };
}

const run = (created: BackgroundCommands, command: string, options: { timeout?: number; signal?: AbortSignal } = {}) => {
  const output: string[] = [];
  return { output, result: created.run(SHELL, command, process.cwd(), { onData: data => output.push(String(data)), ...options }) };
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  for (const created of open) created.close();
  open = [];
});

test('a command that ends in time returns as it would, and leaves nothing behind', async () => {
  const { created, notes, counts } = commands({ moveAfterMs: 30_000 });
  const { output, result } = run(created, 'echo hello; exit 3');
  assert.deepEqual(await result, { exitCode: 3 });
  assert.equal(output.join(''), 'hello\n');
  assert.deepEqual([notes, counts], [[], []]);
});

test('a long command moves to the background, keeps writing its log, and the agent is told when it ends', async () => {
  const { created, notes, counts } = commands({ moveAfterMs: 1_000 });
  const gate = join(mkdtempSync(join(tmpdir(), 'orzen-gate-')), 'go');
  const command = `echo before; while [ ! -e '${gate}' ]; do sleep 0.02; done; echo after; exit 4`;
  const { output, result } = run(created, command);
  const { moved, exitCode } = await result;
  assert.equal(exitCode, 0);
  assert.ok(moved);
  assert.equal(output.join(''), 'before\n');
  assert.deepEqual(counts, [1]);
  assert.equal(created.running(command, process.cwd())?.id, moved.id);
  writeFileSync(gate, '');
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /ended with exit code 4/);
  assert.match(notes[0]!.content, /after/);
  assert.equal(readFileSync(moved.logPath, 'utf8'), 'before\nafter\n');
  assert.deepEqual(counts, [1, 0]);
  assert.equal(created.running(command, process.cwd()), null);
  rmSync(dirname(gate), { recursive: true, force: true });
});

test('a shell killed on its own leaves its command running until what it started has ended', async () => {
  const { created, notes, counts } = commands();
  const { moved } = await run(created, 'echo a; sleep 30 & wait').result;
  assert.ok(moved);
  process.kill(moved.pid, 'SIGTERM');
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /ended with exit code 143, but processes it started are still running/);
  assert.match(notes[0]!.content, /sleep 30/);
  assert.ok(created.running('echo a; sleep 30 & wait', process.cwd()));
  process.kill(-moved.pid, 'SIGKILL');
  await waitFor(() => notes[1], LOADED_MS);
  assert.match(notes[1]!.content, /ended with exit code 143 after/);
  assert.deepEqual(counts, [1, 0]);
});

test('a timeout stops a command in the foreground, and in the background once it has moved', async () => {
  const { created, notes } = commands();
  await assert.rejects(run(created, 'sleep 30', { timeout: 0.05 }).result, /timeout:0.05/);
  const { moved } = await run(created, 'echo x; exec sleep 30', { timeout: 0.3 }).result;
  assert.ok(moved);
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /was stopped because it reached its timeout of 0.3 seconds/);
  assert.equal(alive(moved.pid), false);
});

test('a timeout written in milliseconds is not taken for hours, and the agent hears so', async () => {
  const { created } = commands();
  const { moved } = await run(created, 'echo y; exec sleep 30', { timeout: 60_000 }).result;
  assert.ok(moved);
  assert.match(movedNote(moved, 120, 60_000), /60000 was ignored/);
  assert.equal(alive(moved.pid), true);
  await assert.rejects(run(created, 'true', { timeout: -1 }).result, /Invalid timeout/);
});

test('a sleep does not go on in the background: it is how an agent waits', async () => {
  const { created, notes } = commands();
  await assert.rejects(run(created, 'sleep 30').result, /timeout:0/);
  assert.deepEqual(notes, []);
});

test('a message that comes moves a command that has run a while to the background at once, and stops a sleep', async () => {
  const { created, notes } = commands({ moveAfterMs: 60_000 });
  const gate = join(mkdtempSync(join(tmpdir(), 'orzen-gate-')), 'go');
  const long = run(created, `echo started; while [ ! -e '${gate}' ]; do sleep 0.02; done; echo done`);
  const waiting = run(created, 'sleep 30');
  await waitFor(() => long.output.join('').includes('started'), LOADED_MS);
  await delay(100);
  const fresh = run(created, 'sleep 0.3; echo quick');
  assert.equal(created.moveForMessage(80), 2);
  writeFileSync(gate, '');
  const { moved } = await long.result;
  assert.ok(moved?.forMessage);
  assert.match(movedNote(moved!, created.moveAfterSeconds, null), /A message came for you while this command ran/);
  assert.deepEqual(await waiting.result, { exitCode: 0, cutShort: true }, '后面的没有运行，要说出来');
  assert.deepEqual(await fresh.result, { exitCode: 0 });
  assert.equal(fresh.output.join(''), 'quick\n');
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /done/);
  rmSync(dirname(gate), { recursive: true, force: true });
});

test('stopping the tool call kills a command in the foreground, not one that has moved', async () => {
  const { created } = commands();
  const controller = new AbortController();
  const first = run(created, 'exec sleep 30', { signal: controller.signal }).result;
  controller.abort();
  await assert.rejects(first, /aborted/);
  const later = new AbortController();
  const { moved } = await run(created, 'echo z; exec cat /dev/zero >/dev/null', { signal: later.signal }).result;
  assert.ok(moved);
  later.abort();
  await delay(50);
  assert.equal(alive(moved.pid), true);
});

test('silent commands ask the agent to look, together, less and less often; output starts over', async () => {
  const { created, notes } = commands({ firstCheckMs: 300, moveAfterMs: 20 });
  const first = await run(created, 'echo a; exec tail -f /dev/null').result;
  await delay(120);
  const second = await run(created, 'echo b; exec tail -f /dev/null').result;
  assert.ok(first.moved && second.moved);
  await waitFor(() => notes[0], LOADED_MS);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.content, /check-in, not a completion/);
  assert.ok(notes[0]!.content.includes(first.moved.id) && notes[0]!.content.includes(second.moved.id));
  assert.ok(notes[0]!.content.includes(`process group ${first.moved.pid}`));
  await delay(350);
  assert.equal(notes.length, 1, 'the next check waits twice as long');
  await waitFor(() => notes[1], LOADED_MS);
});

test('a command silent too long is stopped, and the agent told why', async () => {
  const { created, notes } = commands({ firstCheckMs: 60_000, stopSilentMs: 250 });
  const { moved } = await run(created, 'echo a; exec tail -f /dev/null').result;
  assert.ok(moved);
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /was stopped because it printed nothing/);
  assert.equal(alive(moved.pid), false);
});

test('output past the limit stops a command', async () => {
  const { created, notes } = commands({ maxOutputBytes: 100_000, moveAfterMs: 5 });
  const started = run(created, 'exec yes');
  const result = await started.result;
  if (result.moved) {
    await waitFor(() => notes[0], LOADED_MS);
    assert.match(notes[0]!.content, /was stopped because its output passed/);
  } else assert.notEqual(result.exitCode, 0);
});

test('the same command is not started twice in the background', async () => {
  const { created } = commands();
  const { moved } = await run(created, 'echo a; exec tail -f /dev/null').result;
  assert.ok(moved);
  const found = created.running('echo a; exec tail -f /dev/null', process.cwd());
  assert.ok(found);
  assert.match(alreadyRunningNote(found), /Not started/);
  assert.equal(created.running('echo a; exec tail -f /dev/null', '/tmp'), null);
});

test('closing ends everything without waking the agent, and removes the logs', async () => {
  const { created, notes, counts } = commands();
  const { moved } = await run(created, 'echo a; exec tail -f /dev/null').result;
  assert.ok(moved);
  created.close();
  await waitFor(() => !alive(moved.pid), LOADED_MS);
  await delay(150);
  assert.deepEqual(notes, []);
  assert.deepEqual(counts, [1]);
  assert.equal(existsSync(moved.logPath), false);
});

function queue() {
  const sent: { content: string; summary: string }[] = [];
  const shown: string[] = [];
  const notes = new NoteQueue({ gatherMs: 40, send: (content, summary) => sent.push({ content, summary }), show: summary => shown.push(summary) });
  return { notes, sent, shown };
}
const note = (name: string, killed = false) => ({ content: `${name} ended`, summary: `结束：${name}`, killed });

test('what comes in while the agent works goes with its next tool result, never as a message of its own', async () => {
  const { notes, sent, shown } = queue();
  notes.running(true);
  notes.add(note('a'));
  notes.add(note('b'));
  await delay(80);
  assert.deepEqual(sent, []);
  assert.equal(notes.forTool(), '[Background commands, since your last step]\n\na ended\n\nb ended');
  assert.deepEqual(shown, ['结束：a', '结束：b']);
  assert.equal(notes.forTool(), null);
  notes.running(false);
  await delay(80);
  assert.deepEqual(sent, [], 'the agent has seen them');
});

test('what the agent did not see by the end of its run comes in one message, with what ends together', async () => {
  const { notes, sent } = queue();
  notes.running(true);
  notes.add(note('a'));
  notes.running(false);
  notes.add(note('b'));
  await delay(100);
  assert.deepEqual(sent, [{ content: 'a ended\n\n---\n\nb ended', summary: '结束：a；结束：b' }]);
  notes.add(note('c'));
  notes.running(true);
  await delay(100);
  assert.equal(sent.length, 1, 'a run that starts meanwhile takes it with a tool result');
});

test('a command killed while the agent works is not reported on its own, but is with something else', async () => {
  const { notes, sent } = queue();
  notes.running(true);
  notes.add(note('killed', true));
  notes.running(false);
  await delay(80);
  assert.equal(sent.length, 0);
  notes.running(true);
  notes.add(note('killed', true));
  notes.add(note('finished'));
  notes.running(false);
  await waitFor(() => sent[0], LOADED_MS);
  assert.match(sent[0]!.content, /killed ended[\s\S]*finished ended/);
});

test('a command in the background that something else killed says so', async () => {
  const { created, notes } = commands();
  const { moved } = await run(created, 'echo a; exec tail -f /dev/null').result;
  assert.ok(moved);
  process.kill(-moved.pid, 'SIGKILL');
  await waitFor(() => notes[0], LOADED_MS);
  assert.match(notes[0]!.content, /was killed \(SIGKILL\)/);
  assert.equal(notes[0]!.killed, true);
});

// 2026-12-26: a stopped subagent's command, still in the foreground as its machine was away, went to
// the background two minutes later and worked on.
test('dropping ends what runs in the foreground too, which then goes nowhere, and says nothing', async () => {
  const { created, notes, counts } = commands();
  const { moved } = await run(created, 'echo a; sleep 30 & wait').result;
  const front = run(created, 'echo b; sleep 30 & wait').result;
  await new Promise(resolve => setTimeout(resolve, 20));
  created.drop();
  assert.equal((await front).moved, undefined);
  await waitFor(() => { try { process.kill(-moved!.pid, 0); return false; } catch { return true; } });
  assert.deepEqual([created.moved, notes, counts], [[], [], [1, 0]]);
});
