import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { webhooks } from '../src/extensions/webhooks/index.ts';
import {
  answeredRegistration, connect, deviceCertificate, enrollMachines, FakeDriver, machineConfig, openSession, revocation, followingPhone, PHONE_KEY,
  temporaryDirectory, testHost, waitFor
} from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let receiver: Server;
let url: string;
let received: { body: string; timestamp: string; signature: string; host: string }[];
let registrations: number;
let lives: { type: string; live: unknown[] }[];
let summaries: { id: string; title: string; project: string | null; agents: string[]; state: string; startedAt: string; endedAt: string | null; requests?: { summary: string; conversation: string; title: string; action: string | null }[] }[][];
let statuses: number[];
/// The next delivery of one type fails, its answer waiting for `hold`: a test acts before it is
/// tried again, whatever else the Host posts meanwhile.
let failing: { type: string; hold: Promise<void> } | null;

beforeEach(async () => {
  directory = temporaryDirectory();
  received = [];
  registrations = 0;
  lives = [];
  summaries = [];
  statuses = [];
  failing = null;
  receiver = createServer((request, response) => {
    if (answeredRegistration(request, response)) {
      registrations += 1;
      return;
    }
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      const event = JSON.parse(body) as { type: string; live: unknown[] };
      summaries.push(event.live as typeof summaries[number]);
      if (event.type === 'live') {
        lives.push(event);
        response.writeHead(200).end();
        return;
      }
      received.push({ body, timestamp: String(request.headers['x-orzen-timestamp']), signature: String(request.headers['x-orzen-signature']), host: String(request.headers['x-orzen-host']) });
      if (failing && event.type === failing.type) {
        const { hold } = failing;
        failing = null;
        void hold.then(() => response.writeHead(503).end());
        return;
      }
      response.writeHead(statuses.shift() ?? 200).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const address = receiver.address();
  url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(() => {
  receiver.close();
  directory.remove();
});

async function start(driver: FakeDriver, extensions = [preferences()]): Promise<Host> {
  const host = await testHost(directory.path, [driver], [webhooks({ retryDelaysMs: [20, 20], attentionDelayMs: 30, service: url }), ...extensions]);
  await followingPhone(host);
  await waitFor(() => received.length === 1);
  received.length = 0;
  summaries.length = 0;
  return host;
}

test('a finished turn and an open request are posted, signed, to the configured URL', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    driver.latest.emit({
      type: 'request', nativeId: 'n1', respond: () => undefined,
      data: { request: 'question', questions: [{ id: 'q1', header: '', question: '保留几天？', options: [], multiSelect: false }] }
    });
    driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '日志已整理' } });
    driver.latest.end();
    await waitFor(() => received.length === 2);
    for (const delivery of received) {
      const expected = createHmac('sha256', 'shared').update(`${delivery.timestamp}.${delivery.body}`).digest('hex');
      assert.equal(delivery.signature, `sha256=${expected}`);
    }
    assert.deepEqual(received.map(delivery => delivery.host), ['0'.repeat(32), '0'.repeat(32)], '用登记时拿到的编号');
    assert.equal(registrations, 1, '只登记一次');
    const [question, ended] = received.map(delivery => JSON.parse(delivery.body));
    assert.deepEqual(question.devices, [PHONE_KEY]);
    assert.equal(question.type, 'request.opened');
    assert.equal(question.request.summary, '保留几天？');
    assert.equal(ended.type, 'turn.ended');
    assert.equal(ended.turn.status, 'completed');
    assert.equal(ended.turn.quiet, false, '用户发起的一轮');
    assert.equal(ended.turn.alert, null);
    assert.deepEqual(ended.conversation, {
      id: sent.conversationId, parentId: null, title: '整理日志', agent: 'fake', preview: '日志已整理', continues: null, notifications: null
    });
    assert.equal(ended.host.name, 'test-mac');
  } finally {
    await host.close();
  }
});

test('with no phone paired nothing is posted; a phone removed is told once, then nothing more', async () => {
  const driver = new FakeDriver();
  const host = await testHost(directory.path, [driver], [webhooks({ retryDelaysMs: [20, 20], attentionDelayMs: 30, service: url })]);
  try {
    const owner = await connect(host.port);
    await assert.rejects(owner.call('webhooks.follow', { key: PHONE_KEY }), { code: 'forbidden' });
    await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    driver.latest.end();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual([received.length, registrations], [0, 0], '没有手机就不发、不登记');
    const token = await followingPhone(host);
    const phone = await connect(host.port, token);
    await assert.rejects(phone.call('webhooks.follow', { key: 'iPhone' }), { code: 'invalid' });
    phone.socket.close();
    await waitFor(() => received.length === 1);
    const [device] = (await owner.call('devices.list')).devices;
    await owner.call('machines.revoke', { revocation: revocation(host, device.id) });
    await waitFor(() => received.length === 2);
    assert.deepEqual(JSON.parse(received[1]!.body).devices, []);
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '再整理' });
    driver.latest.end();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(received.length, 2);
    owner.socket.close();
  } finally {
    await host.close();
  }
});

test('a delivery the receiver failed is retried, and one it refused is given up', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    statuses = [503, 503];
    await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '一' });
    driver.latest.end();
    await waitFor(() => received.length === 3);
    assert.equal(new Set(received.map(delivery => JSON.parse(delivery.body).id)).size, 1);
    statuses = [400];
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '二' });
    driver.latest.end();
    await waitFor(() => received.length === 4);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(received.length, 4);
  } finally {
    await host.close();
  }
});

test('a delivery tried again says how things are when it is sent, and a request answered meanwhile is not sent again', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  // Its failure is answered only once the test has acted: tried again 20 ms later, the try can
  // come only after that, however slow the machine (it raced the test on a loaded one).
  const fail = (type: string) => {
    let release!: () => void;
    failing = { type, hold: new Promise<void>(resolve => { release = resolve; }) };
    return release;
  };
  const of = (type: string) => received.map(delivery => JSON.parse(delivery.body)).filter(event => event.type === type);
  try {
    // The turn's end fails once; read before it is tried again, it says nothing waits any more.
    let release = fail('turn.ended');
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '一' });
    driver.latest.end();
    await waitFor(() => of('turn.ended').length === 1, 20_000);
    assert.equal(of('turn.ended')[0].attention, 1);
    await host.service.update(sent.conversationId, { read: true });
    release();
    await waitFor(() => of('turn.ended').length === 2, 20_000);
    const [first, again] = of('turn.ended');
    assert.equal(again.id, first.id, '同一个事件');
    assert.equal(again.attention, 0);
    // A question whose first delivery fails, answered before the second: it does not ring again.
    release = fail('request.opened');
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId: sent.conversationId, text: '二' });
    driver.latest.emit({
      type: 'request', nativeId: 'q', respond: () => undefined,
      data: { request: 'question', questions: [{ id: 'q1', header: '', question: '保留几天？', options: [], multiSelect: false }] }
    });
    await waitFor(() => of('request.opened').length === 1, 20_000);
    const [asked] = of('request.opened');
    host.service.respond(asked.request.id, { answers: { q1: ['7'] } }, { kind: 'user' });
    release();
    await waitFor(() => host.store.taskByKey(asked.id)?.status === 'done', 20_000);
    assert.equal(of('request.opened').length, 1, '答过的请求不再发');
  } finally {
    await host.close();
  }
});

test('a phone among the owners devices is notified by every host it follows; taken out at one, every host lets it go and turns it away', async () => {
  const hosts = await Promise.all(['A', 'B'].map(async name => startHost({
    config: await machineConfig(join(directory.path, name), name), agents: [], log: () => undefined, version: packageVersion(),
    extensions: [webhooks({ retryDelaysMs: [20, 20], attentionDelayMs: 30, service: url })]
  })));
  const [a, b] = hosts as [Host, Host];
  try {
    const owner = enrollMachines([a, b]);
    await waitFor(() => a.machines.find(b.info.id)?.online, 10_000);
    const phones = (host: Host) => host.store.state<Record<string, string>>('webhooks', '', 'phones') ?? {};
    const phone = deviceCertificate(owner, { name: '测试手机' });
    for (const host of hosts) {
      const { body } = await openSession(host.port, phone);
      const connection = await connect(host.port, body.token);
      await connection.call('webhooks.follow', { key: PHONE_KEY });
      connection.socket.close();
    }
    assert.deepEqual(hosts.map(host => phones(host)[phone.deviceId]), [PHONE_KEY, PHONE_KEY], '每台主机都给它发通知');

    const owners = await connect(a.port);
    await owners.call('machines.revoke', { revocation: revocation(a, phone.deviceId) });
    owners.socket.close();
    await waitFor(() => hosts.every(host => !phones(host)[phone.deviceId]), 10_000);
    for (const host of hosts) assert.equal((await openSession(host.port, phone)).status, 403, `${host.info.name} 不再认它`);
  } finally {
    for (const host of hosts) await host.close();
  }
});
