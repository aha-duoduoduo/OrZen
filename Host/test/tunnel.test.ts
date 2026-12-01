import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tunnel } from '../src/extensions/tunnel/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

/// A program that says what the real one says, and notes how it was started.
function fakeProgram(directory: string, body: string): string {
  const path = join(directory, 'fake-tunnel');
  writeFileSync(path, `#!/bin/sh\necho "$@" >> "${directory}/runs"\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

type Status = { state: string; address: string; route: string; reason: string };

/// Asks until the status is as wanted.
async function until(app: { call(method: string): Promise<unknown> }, wanted: (status: Status) => boolean): Promise<Status> {
  for (let tries = 0; tries < 300; tries += 1) {
    const status = await app.call('tunnel.status') as Status;
    if (wanted(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('the status did not come');
}

const serving = 'echo \'{"event":"serving","address":"tcAbC"}\'; exec sleep 30';

test('the address is told among the Host\'s routes, after its own, and to those asking', async () => {
  const directory = temporaryDirectory();
  const program = fakeProgram(directory.path, serving);
  const host = await testHost(directory.path, [new FakeDriver()], [tunnel({ program, checkMs: 20 })]);
  try {
    const app = await connect(host.port);
    const status = await until(app, now => now.state === 'serving');
    assert.equal(status.address, 'tcAbC');
    assert.equal(status.route, 'tailcat://tunnel/tcAbC');
    const own = await app.call('machines.state') as { routes: string[] };
    assert.equal(own.routes.at(-1), 'tailcat://tunnel/tcAbC');
    const run = readFileSync(join(directory.path, 'runs'), 'utf8');
    assert.match(run, new RegExp(`--target 127\\.0\\.0\\.1:${host.port}`));
    await app.call('extensions.configure', { name: 'tunnel', values: { relay: 'derp.example.com:8445', relayOnly: true } });
    await waitFor(() => readFileSync(join(directory.path, 'runs'), 'utf8').includes('--relay derp.example.com:8445 --relay-only'));
    await app.call('extensions.configure', { name: 'tunnel', values: { enabled: false } });
    await until(app, now => now.state === 'off');
    assert.ok(!(await app.call('machines.state') as { routes: string[] }).routes.some(route => route.startsWith('tailcat:')));
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a machine without the program goes on without routes through it', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new FakeDriver()], [tunnel({ program: join(directory.path, 'missing') })]);
  try {
    const app = await connect(host.port);
    const status = await app.call('tunnel.status') as { state: string; reason: string };
    assert.equal(status.state, 'unavailable');
    assert.ok(status.reason);
    assert.ok(!(await app.call('machines.state') as { routes: string[] }).routes.some(route => route.startsWith('tailcat:')));
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a program that stops is started again, also after the extension was turned off and on', async () => {
  const directory = temporaryDirectory();
  const program = fakeProgram(directory.path, 'echo \'{"event":"failed","error":"no relay"}\'; exit 3');
  const host = await testHost(directory.path, [new FakeDriver()], [tunnel({ program, restartMs: 20, checkMs: 1000 })]);
  const runs = () => (existsSync(join(directory.path, 'runs')) ? readFileSync(join(directory.path, 'runs'), 'utf8').trim().split('\n').length : 0);
  try {
    const app = await connect(host.port);
    await waitFor(() => runs() >= 3);
    assert.equal((await until(app, now => Boolean(now.reason))).reason, 'no relay');
    await app.call('extensions.disable', { name: 'tunnel' });
    const before = runs();
    await app.call('extensions.enable', { name: 'tunnel' });
    await waitFor(() => runs() >= before + 3);
  } finally {
    await host.close();
    directory.remove();
  }
});
