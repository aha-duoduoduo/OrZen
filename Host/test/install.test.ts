import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  assert.match(script, /--relay '203\.0\.113\.1:8445\?cert=x&stun=3479'/);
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
