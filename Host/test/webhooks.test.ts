import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { webhooks } from '../src/extensions/webhooks/index.ts';
import type { LiveItem } from '../src/extensions/webhooks/live.ts';
import { LiveSealer, seal, sealedNotice } from '../src/extensions/webhooks/sealed.ts';
import {
  answeredRegistration, connect, deviceCertificate, enrollMachines, FakeDriver, machineConfig, openSession, ownerDevice, revocation, followingPhone, PHONE_KEY, PHONE_SEAL,
  temporaryDirectory, testHost, unsealed, waitFor
} from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let receiver: Server;
let url: string;
let received: { body: string; timestamp: string; signature: string; host: string }[];
let registrations: number;
let statuses: number[];
/// The next delivery of one type fails, its answer waiting for `hold`: a test acts before it is
/// tried again, whatever else the Host posts meanwhile.
let failing: { type: string; hold: Promise<void> } | null;

beforeEach(async () => {
  directory = temporaryDirectory();
  received = [];
  registrations = 0;
  statuses = [];
  failing = null;
  receiver = createServer((request, response) => {
    if (answeredRegistration(request, response)) {
      registrations += 1;
      return;
    }
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      const event = JSON.parse(body) as { type: string };
      if (event.type === 'live') {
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
    const read = (event: any) => unsealed(event.sealed[PHONE_KEY].notice, ['notice', host.info.id, sent.conversationId, event.type, event.request?.id ?? '']);
    assert.deepEqual(read(question), { title: '整理日志', subtitle: '聊天 · test-mac', body: '等待你的回答\n保留几天？' });
    assert.deepEqual(read(ended), { title: '整理日志', subtitle: '聊天 · test-mac', body: '日志已整理' });
    const [item] = question.live;
    const live = (event: any, ...request: string[]) => unsealed(event.sealed[PHONE_KEY].live[0], ['live', host.info.id, item.id, ...request]);
    assert.deepEqual(live(question, item.requests[0].id, sent.conversationId, 'question', ''), { title: '整理日志', agents: ['fake 1'], detail: '保留几天？' });
    assert.deepEqual(live(ended, '', '', '', ''), { title: '整理日志' });
    for (const { body } of received) assert.doesNotMatch(body, /整理|保留|test-mac|fake/, '发出去的没有能看懂的内容');
    assert.equal(ended.type, 'turn.ended');
    assert.equal(ended.turn.status, 'completed');
    assert.equal(ended.turn.quiet, false, '用户发起的一轮');
    assert.equal(ended.turn.alert, false);
    assert.deepEqual(ended.conversation, {
      id: sent.conversationId, parentId: null, continues: null, notifications: null
    });
    assert.deepEqual(ended.host, { id: host.info.id });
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
    await assert.rejects(phone.call('webhooks.follow', { key: PHONE_KEY, seal: 'short' }), { code: 'invalid' });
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

    // 关着推送时移除的手机，重新打开后也不再发给它。
    await followingPhone(host);
    await waitFor(() => received.length === 3);
    await host.extensions.setEnabled('webhooks', false);
    const [again] = (await owner.call('devices.list')).devices;
    await owner.call('machines.revoke', { revocation: revocation(host, again.id) });
    await host.extensions.setEnabled('webhooks', true);
    await waitFor(() => received.length === 4);
    assert.deepEqual(JSON.parse(received[3]!.body).devices, []);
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

test('a phone that gave no key of its own for the texts gets none; one that gives a new one is told anew, by that one', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    const phone = await connect(host.port, await ownerDevice(host));
    await phone.call('webhooks.follow', { key: 'f'.repeat(64) });
    const last = () => JSON.parse(received.at(-1)!.body);
    await waitFor(() => received.length && last().devices.length === 2);
    assert.deepEqual(Object.keys(last().sealed), [PHONE_KEY]);
    assert.doesNotMatch(received.at(-1)!.body, /整理/);
    const next = 'c'.repeat(64);
    await phone.call('webhooks.follow', { key: 'f'.repeat(64), seal: next, language: 'en' });
    await waitFor(() => Object.keys(last().sealed).length === 2);
    const [sealed] = last().sealed['f'.repeat(64)].live;
    const bound = ['live', host.info.id, sent.conversationId, '', '', '', ''];
    assert.equal(unsealed(sealed, bound), null, '别的手机的密钥解不开');
    assert.equal(unsealed(sealed, bound, next)?.title, '整理日志');
    driver.latest.end();
    phone.socket.close();
  } finally {
    await host.close();
  }
});

test('what is sealed opens as the phone opens it, beside its own request alone, and never outgrows its share of a push', () => {
  const sample = JSON.parse(readFileSync(join(import.meta.dirname, '../protocol/fixtures/push-seal.json'), 'utf8'));
  for (const { bound, text, sealed } of [sample.notice, sample.live]) assert.equal(seal(sample.key, bound, text, Buffer.from(sample.nonce, 'hex')), sealed);
  assert.equal(unsealed(sample.notice.sealed, ['notice', 'id-2', 'id-3', 'request.opened', 'id-9'], sample.key), null, '换一个请求就打不开');

  const long = '👩‍👩‍👧‍👦"\n字'.repeat(400);
  const about = { host: 'h', conversation: 'c', kind: 'turn.ended', request: '' };
  const bytes = (sealed: string) => Buffer.from(sealed.slice(1), 'base64').length - 28;
  const notice = sealedNotice(PHONE_SEAL, about, { title: long, subtitle: long, body: long });
  assert.ok(bytes(notice) <= 2000);
  assert.match(unsealed(notice, ['notice', 'h', 'c', 'turn.ended', ''])!.body, /^👩/);
  // Half a character, as a text cut by its length ends in.
  const half = sealedNotice(PHONE_SEAL, about, { title: '甲', subtitle: '', body: '好👍'.slice(0, 2) });
  assert.equal(unsealed(half, ['notice', 'h', 'c', 'turn.ended', ''])!.body, '好');

  const request = { id: 'r', conversation: 'm', title: long, kind: 'permission', action: 'file_change', summary: long, decisions: ['allow', 'deny'] };
  const item: LiveItem = {
    id: 'c', title: long, project: '/tmp/a', state: 'waiting', startedAt: '', endedAt: null, requests: [request],
    agents: ['claude', 'codex', 'pi', 'opencode', 'deepseek', 'antigravity', 'claude']
  };
  const sealer = new LiveSealer();
  const phones = [{ key: PHONE_KEY, seal: PHONE_SEAL }];
  const first = sealer.seal('h', [item], phones)[PHONE_KEY]!;
  assert.ok(bytes(first[0]!) <= 330);
  const said = unsealed(first[0]!, ['live', 'h', 'c', 'r', 'm', 'permission', 'allow,deny'])!;
  assert.ok(said.detail.length > 0 && said.agents[0] === 'claude 2', '再长也看得到要批准什么');
  assert.deepEqual(sealer.seal('h', [item], phones)[PHONE_KEY], first, '没变的不重新加密，否则会当成有变化再推一次');
  assert.notDeepEqual(sealer.seal('h', [{ ...item, title: '乙' }], phones)[PHONE_KEY], first);
});

test('a phone among the owners devices is notified by every host it follows; taken out at one, every host lets it go and turns it away; a host taken out lets go of every phone', async () => {
  const hosts = await Promise.all(['A', 'B'].map(async name => startHost({
    config: await machineConfig(join(directory.path, name), name), agents: [], log: () => undefined, version: packageVersion(),
    extensions: [webhooks({ retryDelaysMs: [20, 20], attentionDelayMs: 30, service: url })]
  })));
  const [a, b] = hosts as [Host, Host];
  try {
    const owner = enrollMachines([a, b]);
    await waitFor(() => a.machines.find(b.info.id)?.online, 10_000);
    const phones = (host: Host) => host.store.state<Record<string, { key: string; seal: string }>>('webhooks', '', 'phones') ?? {};
    const phone = deviceCertificate(owner, { name: '测试手机' });
    for (const host of hosts) {
      const { body } = await openSession(host.port, phone);
      const connection = await connect(host.port, body.token);
      await connection.call('webhooks.follow', { key: PHONE_KEY, seal: PHONE_SEAL });
      connection.socket.close();
    }
    assert.deepEqual(hosts.map(host => phones(host)[phone.deviceId]?.seal), [PHONE_SEAL, PHONE_SEAL], '每台主机都给它发通知');

    const owners = await connect(a.port);
    await owners.call('machines.revoke', { revocation: revocation(a, phone.deviceId) });
    owners.socket.close();
    await waitFor(() => hosts.every(host => !phones(host)[phone.deviceId]), 10_000);
    for (const host of hosts) assert.equal((await openSession(host.port, phone)).status, 403, `${host.info.name} 不再认它`);

    const tablet = (await openSession(b.port, deviceCertificate(owner, { name: '测试平板' }))).body.token;
    const other = await connect(b.port, tablet);
    await other.call('webhooks.follow', { key: PHONE_KEY, seal: PHONE_SEAL });
    await waitFor(() => Object.keys(phones(b)).length === 1);
    received.length = 0;
    // As the app does: the one taken out is told first, by itself.
    const removed = other.call('machines.revoke', { revocation: revocation(b, b.info.id) });
    // 移除之前就发出、之后才到的登记不算数。
    other.call('webhooks.follow', { key: PHONE_KEY, seal: 'c'.repeat(64) }).catch(() => undefined);
    await removed;
    await waitFor(() => Object.keys(phones(b)).length === 0, 10_000);
    // 推送服务也听到它不再有手机。
    await waitFor(() => received.length > 0 && JSON.parse(received.at(-1)!.body).devices.length === 0);
    // 没听说它被移除的手机，带着原来的令牌也连不回来，交不了密钥。
    await assert.rejects(connect(b.port, tablet));
    other.socket.close();
  } finally {
    for (const host of hosts) await host.close();
  }
});
