import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodexAppServer } from '../src/agents/codex/client.ts';
import { LineProcess } from '../src/contracts/line-process.ts';
import { temporaryDirectory } from './helpers.ts';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/// A program that writes its process ID, answers `initialize` with an error and keeps running.
function refusingCodex(folder: string): string {
  const script = join(folder, 'codex.mjs');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(folder, 'pid'))}, String(process.pid));
process.stdin.on('data', chunk => {
  for (const line of String(chunk).split('\\n').filter(Boolean)) {
    const { id } = JSON.parse(line);
    if (id !== undefined) process.stdout.write(JSON.stringify({ id, error: { code: -1, message: 'not signed in' } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`);
  const executable = join(folder, 'codex');
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(executable, 0o755);
  return executable;
}

test('a Codex that fails to start is not left running', async () => {
  const folder = temporaryDirectory();
  try {
    await assert.rejects(CodexAppServer.start({
      executable: refusingCodex(folder.path), environment: async () => process.env, hostVersion: 'test', log: () => undefined
    }), /not signed in/);
    assert.equal(alive(Number(readFileSync(join(folder.path, 'pid'), 'utf8'))), false);
  } finally {
    folder.remove();
  }
});

test('a process that ignores SIGTERM is killed once the grace is over, so stopping it ends', async () => {
  const child = await LineProcess.start(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {}, {
    label: 'stubborn', log: () => undefined, trace: null, onMessage: () => undefined, onExit: () => undefined
  });
  const started = Date.now();
  await child.stop({ terminate: false, graceMs: 100 });
  assert.equal(child.alive, false);
  assert.ok(Date.now() - started < 2_000);
});
