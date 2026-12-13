import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { temporaryDirectory } from './helpers.ts';

// What ps and lsof say of a running program whose app was replaced, which is all a Host has to go
// on under an OrZen Host.app of any earlier version: with it unseen, every folder the Host had not
// read stays refused until the Mac restarts, and nothing says why.
test('the Host sees that the app it came with was replaced, moved aside as Sparkle does it, and ends the launcher to have it start again',
  { skip: process.platform !== 'darwin' }, async () => {
    const directory = temporaryDirectory();
    const app = join(directory.path, 'OrZen.app');
    const helper = join(app, 'Contents/Library/Helpers/OrZen Host.app/Contents/MacOS/OrZen Host');
    mkdirSync(dirname(helper), { recursive: true });
    execFileSync('/usr/bin/clang', ['-o', helper, fileURLToPath(new URL('../macos/main.c', import.meta.url))]);
    const host = join(directory.path, 'host.ts');
    const module = fileURLToPath(new URL('../src/core/mac-app.ts', import.meta.url));
    writeFileSync(host, `import { MacApp } from ${JSON.stringify(module)};
const app = MacApp.carrying(${JSON.stringify(join(app, 'Contents/Resources/Host/node'))})!;
process.stdin.on('data', async data => { if (String(data) === 'restart\\n') app.restart(); else console.log(await app.replaced()); });
`);
    const launcher = join(directory.path, 'launcher.mjs');
    writeFileSync(launcher, `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(host)}], { stdio: 'inherit' });
process.on('SIGTERM', () => { child.kill(); process.exit(0); });
`);
    const running = spawn(helper, [process.execPath, launcher], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: running.stdout })[Symbol.asyncIterator]();
    const replaced = async () => {
      running.stdin.write('replaced\n');
      return (await lines.next()).value;
    };
    try {
      assert.equal(await replaced(), 'false');
      cpSync(app, join(directory.path, 'new.app'), { recursive: true });
      renameSync(app, join(directory.path, 'old.app'));
      assert.equal(await replaced(), 'false', '新的还没放好');
      renameSync(join(directory.path, 'new.app'), app);
      assert.equal(await replaced(), 'true');
      rmSync(join(directory.path, 'old.app'), { recursive: true });
      assert.equal(await replaced(), 'true');
      running.stdin.write('restart\n');
      assert.deepEqual(await once(running, 'exit'), [0, null]);
    } finally {
      running.kill();
      directory.remove();
    }
  });
