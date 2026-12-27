// Commands a borrowed agent runs on another machine, with the real Claude Code on made-up commands:
// one still running goes to the background by itself, and what it came to reaches the conversation
// once, after its turn, a connection cut meanwhile and a restart of the machine lending the agent;
// commands a restart of the machine itself cuts are told and not run again; stopping one ends its
// own processes and no others, those it started in Windows from WSL too. About 5 minutes, a few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/remote-commands-e2e.ts          both ends here
//   … remote-commands-e2e.ts lend <address of this machine>     lends Claude Code to another, prints
//                                                               the line to run there
//   … remote-commands-e2e.ts <the line's address>               on that machine: its commands
//   … remote-commands-e2e.ts stop                               only the last check, without an agent
//
// The other machine needs this folder and Node, nothing installed; temporary data on both.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer, connect, type Socket } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { ConversationCommands } from '../src/agents/remote/commands.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { freePort, ownerKey, signedBy } from '../test/helpers.ts';
import { e2eConfig } from './e2e-client.ts';

const LOOPBACK = '127.0.0.1';
const environment = loginEnvironment();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'orzen-commands-e2e-')));
const log = (event: string, data?: unknown) => { if (process.env.E2E_LOG) console.log(event, JSON.stringify(data)); };
async function step(name: string, body: () => Promise<unknown>): Promise<void> {
  const began = Date.now();
  await body();
  console.log(`✓ ${name}（${Math.round((Date.now() - began) / 1000)} 秒）`);
}
const pause = (seconds: number) => new Promise(resolve => setTimeout(resolve, seconds * 1000));

interface Entry { hostId: string; name: string; key: string }

/// Lends Claude Code through a way that can be cut, and does as the other machine asks: /enroll, /cut, /open, /restart.
async function lend(address: string): Promise<{ at: string; close(): Promise<void> }> {
  const secret = randomBytes(16).toString('hex');
  const owner = ownerKey();
  const port = await freePort();
  const project = join(root, 'lender-project');
  mkdirSync(project, { recursive: true });
  const claude = () => new ClaudeDriver({ executablePath: null, dataDirectory: join(root, 'lender'), environment, log });
  const start = () => {
    const driver = claude();
    return startHost({ config: { ...e2eConfig(join(root, 'lender'), project, secret, { hostName: 'e2e-lender' }), port }, log, agents: [driver], remote: { runs: [driver] } });
  };
  let host = await start();
  const sockets = new Set<Socket>();
  let cut = false;
  const way = tcpServer(socket => {
    if (cut) return socket.destroy();
    const far = connect(port, LOOPBACK);
    sockets.add(socket);
    socket.pipe(far).pipe(socket);
    const end = () => { socket.destroy(); far.destroy(); sockets.delete(socket); };
    socket.on('error', end).on('close', end);
    far.on('error', end).on('close', end);
  });
  await new Promise<void>(resolve => way.listen(0, address, resolve));
  const route = `ws://${address}:${(way.address() as { port: number }).port}`;
  const time = new Date().toISOString();
  const signed = (entry: Entry) => signedBy(owner.privateKey, { hostId: entry.hostId, name: entry.name, key: entry.key, issuedAt: time });
  const control = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', async () => {
      const [, given, action] = (request.url ?? '').split('/');
      if (given !== secret) return void response.writeHead(404).end();
      let answer: unknown = null;
      if (action === 'enroll') {
        const other = JSON.parse(body) as Entry;
        const own = host.machines.state();
        host.machines.enroll(owner.key, signed(own), [{ hostId: other.hostId, name: other.name, routes: [], updatedAt: time }]);
        answer = { key: owner.key, signed: signed(other), lender: { hostId: own.hostId, name: own.name, routes: [route], updatedAt: time } };
      } else if (action === 'cut') {
        cut = true;
        for (const socket of sockets) socket.destroy();
      } else if (action === 'open') cut = false;
      else if (action === 'restart') {
        await host.close();
        host = await start();
      }
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>(resolve => control.listen(0, address, resolve));
  return {
    at: `http://${address}:${(control.address() as { port: number }).port}/${secret}`,
    close: async () => { control.close(); way.close(); for (const socket of sockets) socket.destroy(); await host.close(); }
  };
}

async function run(at: string): Promise<void> {
  const ask = async (action: string, body?: unknown) => (await fetch(`${at}/${action}`, { method: 'POST', body: JSON.stringify(body ?? null) })).json() as Promise<any>;
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  const port = await freePort();
  const start = () => {
    const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log });
    return startHost({ config: { ...e2eConfig(join(root, 'here'), project, randomUUID(), { hostName: 'e2e-here' }), port }, log, agents: [driver], extensions: [automation()], remote: { uses: [driver] } });
  };
  let host: Host = await start();
  const until = async <T>(check: () => T | null | undefined | false, label: string, seconds = 120): Promise<T> => {
    for (const deadline = Date.now() + seconds * 1000; ;) {
      const value = check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await pause(0.1);
    }
  };
  const texts = (id: string, kind: string) => host.store.conversationItems(id).filter(item => item.kind === kind).map(item => String(item.data.text ?? ''));
  const told = (id: string) => texts(id, 'user').filter(text => text.includes('后台'));
  const idle = (id: string) => host.store.conversation(id)?.status === 'idle' && !host.store.runningTurn(id);
  const say = async (command: string, background: boolean) => {
    const text = `Call the machine Bash tool once with exactly this command${background ? ' and run_in_background true' : ', without run_in_background'}:\n\n${command}\n\nThen end your turn. Do nothing else. When you are later told that it ended, answer with the word its last output line holds, or with "cut" if it was cut short; never run it again.`;
    const { conversationId } = await host.service.send({ requestId: randomUUID(), from: { kind: 'user' }, create: { agent: 'claude-code', model: 'haiku', permissionMode: 'bypassPermissions', kind: 'project', cwd: project }, text });
    return conversationId;
  };
  const inBackground = (id: string, seconds?: number) => until(() => idle(id) && host.store.conversation(id)?.continues === 'background', '命令在后台，这一轮结束', seconds);
  const once = async (id: string, word: string, label: string, seconds?: number) => {
    await until(() => told(id).length > 0 && idle(id) && texts(id, 'assistant').some(text => text.includes(word)), label, seconds);
    await pause(2);
    assert.equal(told(id).length, 1, `${label}：只收到一次`);
    assert.equal(host.store.conversation(id)?.continues ?? null, null);
  };
  const ran = (name: string) => readFileSync(join(project, name), 'utf8').trim().split('\n').length;
  const job = (name: string, seconds: number) => `echo ran >> ${name}; for i in $(seq ${seconds}); do sleep 1; done; echo word-${name}`;
  try {
    const own = host.machines.state();
    const { key, signed, lender } = await ask('enroll', { hostId: own.hostId, name: own.name, key: own.key });
    host.machines.enroll(key, signed, [lender]);
    assert.ok(await host.machines.ready(lender.hostId, 30_000), '连上出借的主机');

    await step('终止一条命令：只结束它自己的进程', () => stopsItsOwn(join(root, 'stop')));

    const long = await say(job('long', 150), false);
    const apart = await say(job('apart', 25), true);
    await step('放到后台后这一轮就结束', () => inBackground(apart));
    await step('断线期间做完的，连回来后收到一次', async () => {
      await ask('cut');
      await pause(35);
      assert.equal(told(apart).length, 0);
      await ask('open');
      await once(apart, 'word-apart', '断线后的结果');
    });
    const restart = await say(job('restart', 30), true);
    await inBackground(restart);
    await step('超过两分钟的前台命令自动转到后台', () => inBackground(long, 160));
    await step('出借的主机重启后，照样收到一次', async () => {
      await ask('restart');
      await once(restart, 'word-restart', '重启后的结果');
    });
    await step('自动转到后台的命令做完后收到一次', () => once(long, 'word-long', '长命令的结果'));
    await step('这台主机重启：告诉对话命令被中断，不重新运行', async () => {
      const cut = await say(job('cut', 300), true);
      await inBackground(cut);
      await host.close();
      host = await start();
      await until(() => told(cut).length > 0, '中断的说明');
      // Counted as it is told: what the agent runs after reading it is its own choice.
      assert.equal(ran('cut'), 1, 'OrZen 没有重新运行');
      assert.match(told(cut)[0]!, /被中断，没有重新运行/);
      await until(() => idle(cut), '读完说明后这一轮结束');
      await pause(2);
      assert.equal(told(cut).length, 1);
    });
    for (const name of ['long', 'apart', 'restart']) assert.equal(ran(name), 1, `${name} 只运行一次`);
    console.log(`\n全部通过（${hostname()}，${process.platform}）`);
  } finally {
    await host.close();
  }
}

async function stopsItsOwn(directory: string): Promise<void> {
  const notes: string[] = [];
  const commands = new ConversationCommands(directory);
  commands.onNote = (_id, note) => notes.push(note.content);
  const background = async (command: string) => (await commands.of('one').run({ shell: '/bin/bash', args: ['-c'] }, command, directory, { onData: () => undefined, background: true })).moved!;
  mkdirSync(directory, { recursive: true });
  const windows = ['/mnt/c/Windows/System32/PING.EXE', '/mnt/c/Windows/System32/tasklist.exe'].every(existsSync);
  // Pings that differ only in their count, so each is known by its command line, also from another
  // run's of this script.
  const first = 7_000 + randomInt(1_000_000) * 2, second = first + 1;
  const pings = () => execFileSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'PING.EXE\'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8' });
  const pinging = (count: number) => pings().includes(` -n ${count} `);
  const command = (count: number) => windows ? `/mnt/c/Windows/System32/PING.EXE -n ${count} 127.0.0.1 > /dev/null & sleep ${count}; true` : `sleep ${count} & sleep ${count}; true`;
  const alive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  try {
    const [stopped, left] = [await background(command(first)), await background(command(second))];
    await pause(3);
    if (windows) assert.ok(pinging(first) && pinging(second), 'Windows 里的两个进程都在');
    execFileSync('/bin/bash', ['-c', `kill -9 -- -${stopped.pid}`]);
    await pause(3);
    assert.ok(!alive(stopped.pid) && alive(left.pid));
    if (windows) {
      assert.ok(pinging(second), '另一条命令在 Windows 里的进程还在');
      assert.ok(!pinging(first), '终止的命令在 Windows 里的进程没有结束');
    }
  } finally {
    commands.close();
    if (windows) for (const line of pings().split('\n').filter(entry => [first, second].some(count => entry.includes(` -n ${count} `)))) {
      execFileSync('/mnt/c/Windows/System32/taskkill.exe', ['/F', '/PID', line.trim().split(' ')[0]!]);
    }
  }
}

let lending: Awaited<ReturnType<typeof lend>> | null = null;
try {
  const [mode, address] = process.argv.slice(2);
  if (mode === 'lend') {
    lending = await lend(address ?? LOOPBACK);
    console.log(`node --disable-warning=ExperimentalWarning scripts/remote-commands-e2e.ts ${lending.at}`);
    await new Promise(resolve => process.once('SIGTERM', resolve).once('SIGINT', resolve));
  } else if (mode === 'stop') {
    await step('终止一条命令：只结束它自己的进程', () => stopsItsOwn(join(root, 'stop')));
  } else {
    if (!mode) lending = await lend(LOOPBACK);
    await run(mode ?? lending!.at);
  }
} finally {
  await lending?.close();
  rmSync(root, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
