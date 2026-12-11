import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Installs } from '../src/server/machines/install.ts';

const options = { routes: () => ['ws://10.0.0.2:8765', 'tailcat://tunnel/tcabc'], name: () => 'Mac', claudeHere: () => true, relay: () => '203.0.113.1:8445?cert=x&stun=3479', source: '/src' };

test('a command serves its machine once, then says who joined', () => {
  const installs = new Installs(options);
  const { id, command } = installs.prepare('vps-2');
  const secret = /\?t=([\w-]+)/.exec(command)![1]!;
  assert.match(command, /tailcat" forward tcabc \d+:8765/);
  assert.equal(installs.allows(secret), true);
  const script = installs.script(secret)!;
  assert.match(script, /CLAUDE_MACHINE='Mac'/);
  assert.match(script, /--relay='203\.0\.113\.1:8445\?cert=x&stun=3479'/);
  assert.match(script, /NAME="\$\{ORZEN_HOST_NAME:-vps-2\}"/);
  assert.deepEqual(installs.status(id), { joined: null, expired: false });
  assert.throws(() => installs.join(secret, { hostId: 'h', token: 't', routes: ['ws://1.2.3.4:1'] }), /不完整/);
  installs.join(secret, { hostId: 'h', name: 'vps-2', token: 't', routes: ['tailcat://tunnel/tcnew'] });
  assert.deepEqual(installs.status(id).joined, { hostId: 'h', name: 'vps-2', routes: ['tailcat://tunnel/tcnew'], token: 't' });
  // Used: neither the script nor the Host is given again, nor another report taken.
  assert.equal(installs.allows(secret), false);
  assert.equal(installs.script(secret), null);
  assert.throws(() => installs.join(secret, { hostId: 'x', token: 't', routes: ['tailcat://tunnel/tcx'] }), /失效/);
});

test('this Host\'s name reaches the new machine as it is, whatever it holds', () => {
  const name = `Mac "$(touch ran)" \`touch ran\` it's`;
  const installs = new Installs({ ...options, name: () => name });
  const secret = /\?t=([\w-]+)/.exec(installs.prepare('vps-2').command)![1]!;
  const script = installs.script(secret)!;
  const line = script.split('\n').find(line => line.startsWith('CLAUDE_MACHINE='));
  assert.ok(line, '名字放进一个变量');
  const folder = mkdtempSync(join(tmpdir(), 'orzen-install-'));
  try {
    assert.equal(execFileSync('bash', ['-c', `${line}\nprintf %s "$CLAUDE_MACHINE"`], { cwd: folder, encoding: 'utf8' }), name);
    assert.equal(existsSync(join(folder, 'ran')), false, '名字里的命令没有执行');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  assert.match(script, /echo "ORZEN_CLAUDE_MACHINE=\$CLAUDE_MACHINE"/);
});

test('without a tunnel or the source there is no command', () => {
  assert.throws(() => new Installs({ ...options, routes: () => ['ws://10.0.0.2:8765'] }).prepare(null), /隧道/);
  assert.throws(() => new Installs({ ...options, source: null }).prepare(null), /源码/);
  assert.equal(new Installs(options).script('nothing'), null);
});

// 2026-12-08: a ticket is 24 random bytes in base64url, about one in 64 starting with "-", which the
// join step's argument parser took for an option and refused ("ambiguous"), after the Host was in.
test('the join step reads its values as given, a ticket starting with "-" too', () => {
  const installs = new Installs(options);
  const secret = /\?t=([\w-]+)/.exec(installs.prepare('vps-2').command)![1]!;
  const line = installs.script(secret)!.split('\n').find(line => line.includes('install-join.ts'))!;
  const folder = mkdtempSync(join(tmpdir(), 'orzen-install-'));
  try {
    // The join script as it is, up to where it has read its values.
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../scripts/install-join.ts'), 'utf8');
    const parsed = source.slice(0, source.indexOf('\n', source.indexOf('parseArgs({')) + 1);
    mkdirSync(join(folder, 'host/scripts'), { recursive: true });
    writeFileSync(join(folder, 'host/scripts/install-join.ts'), `${parsed}console.log(JSON.stringify(values));\n`);
    const ticket = '-Ab_c-d';
    const shell = `TICKET='${ticket}' LISTEN=8765 CONFIG_DIR=/c MAC=http://127.0.0.1:41000 BOOT='${folder}'\n${line}`;
    const values = JSON.parse(execFileSync('bash', ['-c', shell], { encoding: 'utf8' }));
    assert.deepEqual(values, { port: '8765', 'token-file': '/c/token', to: 'http://127.0.0.1:41000', ticket, relay: '203.0.113.1:8445?cert=x&stun=3479' });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// 2026-12-09: a server installed by the command ran "2.0.0-dev" with no commit, the bundle's being
// in a header the script did not keep, so the apps never offered it an update.
test('the Host a command downloads keeps the commit its bundle is at', async () => {
  const installs = new Installs(options);
  const secret = /\?t=([\w-]+)/.exec(installs.prepare('vps-2').command)![1]!;
  const lines = installs.script(secret)!.split('\n');
  const download = lines.slice(lines.findIndex(line => line.startsWith('echo "下载 OrZen Host')), lines.findIndex(line => line.startsWith('mkdir -p "$CONFIG_DIR"')));
  const folder = mkdtempSync(join(tmpdir(), 'orzen-install-'));
  const build = JSON.stringify({ commit: 'abc1234', date: '2026-12-08' });
  mkdirSync(join(folder, 'bundle/src'), { recursive: true });
  writeFileSync(join(folder, 'bundle/src/main.ts'), '');
  const bundle = execFileSync('tar', ['-czf', '-', '-C', join(folder, 'bundle'), 'src']);
  const server = createServer((request, response) => {
    response.writeHead(request.headers.authorization === `Bearer ${secret}` ? 200 : 403, { 'content-type': 'application/gzip', 'x-orzen-build': build });
    response.end(bundle);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const boot = join(folder, 'boot');
    mkdirSync(boot);
    const shell = `set -euo pipefail\nTICKET='${secret}' ARCH=x64 BOOT='${boot}' MAC=http://127.0.0.1:${(server.address() as AddressInfo).port}\n${download.join('\n')}`;
    await promisify(execFile)('bash', ['-c', shell]);
    assert.ok(existsSync(join(boot, 'host/src/main.ts')));
    assert.deepEqual(JSON.parse(readFileSync(join(boot, 'host/build.json'), 'utf8')), JSON.parse(build));
  } finally {
    server.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
