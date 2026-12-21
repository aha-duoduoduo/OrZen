import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock, test } from 'node:test';
import { Installs } from '../src/server/machines/install.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, temporaryDirectory, testConfig } from './helpers.ts';

const options = { routes: () => ['ws://10.0.0.2:8765', 'tailcat://tunnel/tcabc'], relay: () => '203.0.113.1:8445?cert=x&stun=3479', source: '/src', settled: () => null, macImage: null };

test('a command serves its machine once, then says who joined', () => {
  const installs = new Installs(options);
  const { id, command } = installs.prepare('vps-2');
  const secret = /\?t=([\w-]+)/.exec(command)![1]!;
  assert.match(command, /tailcat" forward tcabc \d+:8765/);
  assert.equal(installs.allows(secret), true);
  const script = installs.script(secret)!;
  assert.match(script, /--relay='203\.0\.113\.1:8445\?cert=x&stun=3479'/);
  assert.match(script, /NAME="\$\{ORZEN_HOST_NAME:-vps-2\}"/);
  assert.deepEqual(installs.status(id), { joined: null, expired: false });
  assert.throws(() => installs.join(secret, { hostId: 'h', token: 't', routes: ['ws://1.2.3.4:1'] }), /不完整/);
  installs.join(secret, { hostId: 'h', name: 'vps-2', token: 't', routes: ['tailcat://tunnel/tcnew'] });
  assert.deepEqual(installs.status(id).joined, { hostId: 'h', name: 'vps-2', routes: ['tailcat://tunnel/tcnew'], token: 't' });
  assert.equal(installs.allows(secret), false);
  assert.equal(installs.script(secret), null);
  assert.throws(() => installs.join(secret, { hostId: 'x', token: 't', routes: ['tailcat://tunnel/tcx'] }), /失效/);
});

// 2026-12-19: on Grok's cloud Mac the install stopped at "版本 $VERSION；": a Mac's bash 3.2 under a
// UTF-8 locale reads the bytes of a non-ASCII character after a name as part of the name
// ("VERSION\u00ef…: unbound variable"). A name before such text is written ${NAME}.
test('no shell variable runs into non-ASCII text', () => {
  const repository = fileURLToPath(new URL('../..', import.meta.url));
  const shellFiles = (directory: string): string[] => readdirSync(join(repository, directory), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && (entry.name.endsWith('.sh') || directory === 'Host/bin'))
    .map(entry => join(entry.parentPath, entry.name));
  const texts = ['Host/scripts', 'Host/bin', 'scripts'].flatMap(shellFiles).map(path => ({ path: relative(repository, path), text: readFileSync(path, 'utf8') }));
  for (const macImage of [null, 'https://example.com/OrZen.dmg']) {
    const installs = new Installs({ ...options, macImage });
    const { command } = installs.prepare('名称');
    texts.push({ path: `install command (${macImage ? 'Mac' : 'Linux'})`, text: command });
    texts.push({ path: `install script (${macImage ? 'Mac' : 'Linux'})`, text: installs.script(/\?t=([\w-]+)/.exec(command)![1]!)! });
  }
  const found = texts.flatMap(({ path, text }) => text.split('\n').flatMap((line, index) => /(?<![\\$])\$[A-Za-z_]\w*[^\x00-\x7F]/.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : []));
  assert.deepEqual(found, []);
});

// 2026-12-19: pasted into an interactive bash 3.2, the command stopped at "!: event not found";
// it expands "!" as history even in $!, which later versions leave alone, but not in ${!}.
test('the install command has no "!" an interactive shell expands as history', () => {
  for (const macImage of [null, 'https://example.com/OrZen.dmg']) {
    const { command } = new Installs({ ...options, macImage }).prepare('名称');
    assert.doesNotMatch(command.replaceAll('${!}', ''), /!/);
  }
});

// 2026-12-19, the user: installing on a Mac is the personal edition's only (its identity names the
// disk image); the public one's command and script are for Linux, as before.
test('only an identity with a Mac disk image makes a command for a Mac', () => {
  const linux = new Installs(options);
  const plain = linux.prepare(null).command;
  assert.doesNotMatch(plain, /Darwin|hdiutil|Mac/);
  const script = linux.script(/\?t=([\w-]+)/.exec(plain)![1]!)!;
  assert.match(script, /"只能装在 Linux 上"/);
  assert.doesNotMatch(script, /Darwin|macOS|sysctl/);
  const mac = new Installs({ ...options, macImage: 'https://example.com/OrZen.dmg' });
  const both = mac.prepare(null).command;
  assert.match(both, /Darwin.*curl -fsSL -o "\$T\/OrZen\.dmg" https:\/\/example\.com\/OrZen\.dmg.*else curl -fsSL https:\/\/github\.com\/tailscale/);
  assert.match(mac.script(/\?t=([\w-]+)/.exec(both)![1]!)!, /Darwin\) PLATFORM=darwin/);
});

// 2026-12-19: a cloud machine runs the command when an agent gets to it, with no settings panel
// open to add it; an app connected later adds it, until the machine is among the owner's.
test('a machine that joined waits for an app to add it, until it is among the owner\'s machines', () => {
  const added = new Set<string>();
  const installs = new Installs({ ...options, settled: hostId => added.has(hostId) ? 'added' as const : null });
  const { id, command } = installs.prepare(null);
  const secret = /\?t=([\w-]+)/.exec(command)![1]!;
  assert.deepEqual(installs.pending(), []);
  installs.join(secret, { hostId: 'h', name: 'Grok 云 Linux', token: 't', routes: ['tailcat://tunnel/tcnew'] });
  assert.deepEqual(installs.pending(), [{ id, hostId: 'h', name: 'Grok 云 Linux', routes: ['tailcat://tunnel/tcnew'], token: 't' }]);
  added.add('h');
  assert.deepEqual(installs.pending(), []);
  // An app added it before the settings panel asked: the panel hears it was added, not that its
  // command expired, and the command stays used.
  assert.deepEqual(installs.status(id), { joined: null, expired: false, added: 'h' });
  assert.equal(installs.allows(secret), false);
  // Removed again by the owner: it is not added back.
  added.delete('h');
  assert.deepEqual(installs.pending(), []);
});

// A Host taken out of the owner's devices keeps its number when it is installed again, and a
// number taken out never joins again: the panel says so instead of closing as if it was added.
test('a machine once taken out is not reported added', () => {
  const installs = new Installs({ ...options, settled: hostId => hostId === 'old' ? 'removed' : null });
  const { id, command } = installs.prepare(null);
  const secret = /\?t=([\w-]+)/.exec(command)![1]!;
  // Refused as it reports, so the command fails on the machine too.
  assert.throws(() => installs.join(secret, { hostId: 'old', name: 'n', token: 't', routes: ['tailcat://tunnel/tcnew'] }), /移除过/);
  assert.equal(installs.allows(secret), false);
  assert.deepEqual(installs.pending(), []);
  assert.deepEqual(installs.status(id), { joined: null, expired: false, removed: true });
});

// Both ways of asking give a joined machine's owner token for 24 hours, then neither does.
test('a joined machine\'s token is given for 24 hours, by either question', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-19T00:00:00Z') });
  try {
    const installs = new Installs(options);
    const { id, command } = installs.prepare(null);
    installs.join(/\?t=([\w-]+)/.exec(command)![1]!, { hostId: 'h', name: 'n', token: 't', routes: ['tailcat://tunnel/tcnew'] });
    mock.timers.tick(24 * 60 * 60_000 - 1);
    assert.equal(installs.status(id).joined?.token, 't');
    assert.equal(installs.pending().length, 1);
    mock.timers.tick(2);
    assert.equal(installs.status(id).joined, null);
    assert.deepEqual(installs.pending(), []);
  } finally {
    mock.timers.reset();
  }
});

// The name goes into the script in double quotes: one that would end or expand there is dropped.
test('a name of any language is kept, one that would run in the script is not', () => {
  const installs = new Installs(options);
  const nameIn = (name: string) => {
    const secret = /\?t=([\w-]+)/.exec(installs.prepare(name).command)![1]!;
    return /NAME="\$\{ORZEN_HOST_NAME:-(.*)\}"/.exec(installs.script(secret)!)![1];
  };
  assert.equal(nameIn('Grok 云 Mac'), 'Grok 云 Mac');
  for (const name of ['a"; rm -rf ~; "', 'a$(id)', 'a`id`', 'a}b', 'a\nb']) assert.equal(nameIn(name), '');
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
    const joinScript = fileURLToPath(new URL('../scripts/install-join.ts', import.meta.url));
    mkdirSync(join(folder, 'host/scripts'), { recursive: true });
    writeFileSync(join(folder, 'host/scripts/install-join.ts'), `import { parseJoinArgs } from ${JSON.stringify(joinScript)};\nconsole.log(JSON.stringify(parseJoinArgs()));\n`);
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
    const shell = `set -euo pipefail\nTICKET='${secret}' PLATFORM=linux ARCH=x64 BOOT='${boot}' MAC=http://127.0.0.1:${(server.address() as AddressInfo).port}\n${download.join('\n')}`;
    await promisify(execFile)('bash', ['-c', shell]);
    assert.ok(existsSync(join(boot, 'host/src/main.ts')));
    assert.deepEqual(JSON.parse(readFileSync(join(boot, 'host/build.json'), 'utf8')), JSON.parse(build));
  } finally {
    server.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

// A Host run by hand with no owner token takes any connection as its owner, one through its tunnel
// too: such a connection gets no new machine's owner token, and makes no command.
test('a connection that presents nothing gets no install and no command', async () => {
  const directory = temporaryDirectory();
  const host = await startHost({ config: { ...testConfig(directory.path), token: '' }, agents: [], log: () => undefined, version: packageVersion() });
  try {
    const client = await connect(host.port, '');
    for (const method of ['machines.installs', 'machines.installStatus', 'machines.install']) {
      await assert.rejects(client.call(method, { id: 'x' }), /主令牌/, method);
    }
    client.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});
