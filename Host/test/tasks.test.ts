import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { TaskRunner } from '../src/core/tasks.ts';
import { Store } from '../src/store/store.ts';
import { temporaryDirectory, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let store: Store;
let runner: TaskRunner;

beforeEach(() => {
  directory = temporaryDirectory();
  store = new Store(`${directory.path}/host.sqlite`);
  runner = new TaskRunner({ store, log: () => undefined });
});

afterEach(async () => {
  await runner.stop();
  store.close();
  directory.remove();
});

test('a task runs when due, once per key', async () => {
  const ran: string[] = [];
  runner.handle('x.echo', async task => {
    ran.push(String(task.input));
    return { status: 'done', result: 'ok' };
  });
  runner.start();
  const first = runner.schedule({ kind: 'x.echo', key: 'k1', input: 'a', dueAt: Date.now() + 50 });
  const again = runner.schedule({ kind: 'x.echo', key: 'k1', input: 'b' });
  assert.equal(again.id, first.id);
  assert.deepEqual(ran, []);
  await waitFor(() => store.task(first.id)?.status === 'done');
  assert.deepEqual(ran, ['a']);
  assert.equal(store.task(first.id)?.result, 'ok');
});

test('a task can retry later and sleep with its progress', async () => {
  const seen: unknown[] = [];
  runner.handle('x.steps', async task => {
    seen.push(task.checkpoint);
    if (task.attempts === 1) return { status: 'retry', at: Date.now() + 10, error: '暂时失败' };
    if (task.attempts === 2) return { status: 'sleep', until: Date.now() + 10, checkpoint: { step: 2 } };
    return { status: 'done' };
  });
  runner.start();
  const task = runner.schedule({ kind: 'x.steps' });
  await waitFor(() => store.task(task.id)?.status === 'done');
  assert.deepEqual(seen, [null, null, { step: 2 }]);
  assert.equal(store.task(task.id)?.attempts, 3);
});

test('a handler that throws is retried, and a cancelled task does not run', async () => {
  let calls = 0;
  runner.handle('x.flaky', async () => {
    calls += 1;
    throw new Error('坏了');
  });
  runner.handle('x.never', async () => ({ status: 'done' }));
  runner.start();
  const flaky = runner.schedule({ kind: 'x.flaky' });
  await waitFor(() => store.task(flaky.id)?.status === 'scheduled' && calls === 1);
  assert.equal(store.task(flaky.id)?.error, '坏了');
  assert.ok(store.task(flaky.id)!.dueAt > Date.now());
  const never = runner.schedule({ kind: 'x.never', dueAt: Date.now() + 30 });
  runner.cancel(never.id);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store.task(never.id)?.status, 'cancelled');
});

test('a task left running by a stopped Host runs again, and one nobody handles stays put', async () => {
  const orphan = runner.schedule({ kind: 'x.unknown' });
  const interrupted = runner.schedule({ kind: 'x.resume' });
  store.write(tx => tx.putTask({ ...store.task(interrupted.id)!, status: 'running' }));
  const restarted = new TaskRunner({ store, log: () => undefined });
  restarted.handle('x.resume', async () => ({ status: 'done' }));
  restarted.start();
  await waitFor(() => store.task(interrupted.id)?.status === 'done');
  assert.equal(store.task(orphan.id)?.status, 'scheduled');
  await restarted.stop();
});
