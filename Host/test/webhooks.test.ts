import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { webhooks } from '../src/extensions/webhooks/index.ts';
import { requestSummary } from '../src/extensions/webhooks/live.ts';
import {
  answeredRegistration, callTool, connect, deviceCertificate, enrollMachines, FakeDriver, machineConfig, openSession, revocation, followingPhone, PHONE_KEY,
  temporaryDirectory, testHost, waitFor
} from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let receiver: Server;
let url: string;
let received: { body: string; timestamp: string; signature: string; host: string }[];
/// How many times a Host registered itself.
let registrations: number;
/// The `live` events, kept apart: they follow every change of a conversation's state.
let lives: { type: string; live: unknown[] }[];
/// Every event's live summary, in the order they came.
let summaries: { id: string; title: string; project: string | null; agents: string[]; state: string; startedAt: string; endedAt: string | null; requests?: { summary: string; conversation: string; title: string; action: string | null }[] }[][];
/// Status codes the receiver answers with, in order; 200 once they run out.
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
  // The phone telling its key is told on its own, for the service to know it at once.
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

test('the Host\'s own words go with their English, for a phone set to English; what an agent asked goes alone', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: 'abc' });
    driver.latest.emit({
      type: 'request', nativeId: 'n1', respond: () => undefined,
      data: { request: 'question', questions: [{ id: 'q1', header: '', question: '模型返回了错误', options: [], multiSelect: false }] }
    });
    await waitFor(() => received.length === 1);
    assert.equal(JSON.parse(received[0]!.body).english, undefined);
    driver.latest.end('failed', { failure: { class: 'provider', message: '模型返回了错误' } });
    await waitFor(() => received.length === 2);
    assert.deepEqual(JSON.parse(received[1]!.body).english, { '模型返回了错误': 'The model returned an error' });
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

test('a request of the machine\'s own is posted with no conversation', async () => {
  const host = await start(new FakeDriver());
  try {
    const taken = new AbortController();
    void host.service.ask(null, { request: 'permission', action: 'tool', tool: '想要控制', title: '想要控制 System Events', input: {}, canAllowForSession: false, choices: [{ id: 'allow', label: '允许' }] }, taken.signal);
    await waitFor(() => received.length === 1);
    const event = JSON.parse(received[0]!.body);
    assert.equal(event.type, 'request.opened');
    assert.equal(event.conversation, undefined);
    assert.deepEqual(event.request, { id: host.service.machineRequests()[0]!.id, kind: 'permission', summary: '想要控制 System Events', from: null, decisions: [], choices: true });
    // The Lock Screen's items have it, as one of the machine's own, by its name.
    const [own] = event.live;
    assert.deepEqual([own.id, own.title, own.state, own.machine, own.project, own.requests.map((request: { id: string; conversation: string; summary: string }) => [request.id, request.conversation, request.summary])],
      ['machine', event.host.name, 'waiting', true, null, [[host.service.machineRequests()[0]!.id, '', '想要控制 System Events']]]);
    taken.abort();
    assert.deepEqual(host.service.machineRequests(), []);
    // Gone, the Lock Screen is told so by itself.
    const after = await waitFor(() => lives.at(-1));
    assert.deepEqual(after.live, []);
  } finally {
    await host.close();
  }
});

test('the next event names the requests settled since the last, once, for the phone to take their notifications back', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    const taken = new AbortController();
    const asking = { request: 'permission' as const, action: 'tool' as const, tool: '想操作', title: '想操作备忘录', input: {}, canAllowForSession: false, choices: [{ id: 'allow', label: '允许' }] };
    void host.service.ask(sent.conversationId, asking, taken.signal);
    void host.service.ask(null, asking, taken.signal);
    await waitFor(() => received.length === 2);
    const opened = received.map(delivery => JSON.parse(delivery.body));
    assert.deepEqual(opened.map(event => event.closed), [undefined, undefined], '都还在等');
    // Withdrawn by who asked: no one answered, and the turn goes on.
    taken.abort();
    const told = JSON.parse((await waitFor(() => received[2])).body);
    assert.deepEqual([told.type, told.closed.sort()], ['attention', opened.map(event => event.request.id).sort()]);
    driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '日志已整理' } });
    driver.latest.end();
    await waitFor(() => received.length === 4);
    assert.equal(JSON.parse(received[3]!.body).closed, undefined, '只说一次');
  } finally {
    await host.close();
  }
});

test('an event names the project as the apps do, by the name given to it or its folder\'s; a chat has none', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const project = join(directory.path, 'orzen-repo');
    mkdirSync(project);
    const send = async (text: string) => {
      await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: project }, text });
      driver.latest.end();
      await waitFor(() => received.length === Number(text));
      return JSON.parse(received.at(-1)!.body).project;
    };
    assert.deepEqual(await send('1'), { path: project, name: 'orzen-repo' });
    host.store.write(tx => tx.setState('preferences', '', 'values', { projectNames: { [project]: 'OrZen' } }));
    assert.deepEqual(await send('2'), { path: project, name: 'OrZen' });
    await host.service.send({ requestId: 'c', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '闲聊' });
    driver.latest.end();
    await waitFor(() => received.length === 3);
    assert.equal(JSON.parse(received[2]!.body).project, null);
  } finally {
    await host.close();
  }
});

test('every event says how many conversations wait for the user or have news unread, and a change no event told is posted by itself', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '日志已整理' } });
    driver.latest.end();
    await waitFor(() => received.length === 1);
    assert.equal(JSON.parse(received[0]!.body).attention, 1);
    await host.service.update(sent.conversationId, { read: true });
    await waitFor(() => received.length === 2);
    const told = JSON.parse(received[1]!.body);
    assert.deepEqual([told.type, told.attention, told.host.name, 'conversation' in told], ['attention', 0, 'test-mac', false]);
  } finally {
    await host.close();
  }
});

test('a turn ended says when the conversation goes on by itself: with background work, or the next queued message', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '跑测试' });
    driver.latest.backgroundWork = true;
    driver.latest.end();
    await waitFor(() => received.length === 1);
    driver.latest.backgroundWork = false;
    driver.latest.emit({ type: 'turnStarted' });
    assert.equal(host.store.conversation(sent.conversationId)?.continues, null);
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId: sent.conversationId, text: '再跑一遍', delivery: 'queue' });
    driver.latest.end();
    await waitFor(() => received.length === 2);
    driver.latest.end();
    await waitFor(() => received.length === 3);
    const continues = received.map(delivery => JSON.parse(delivery.body).conversation.continues);
    assert.deepEqual(continues, ['background', 'queue', null]);
  } finally {
    await host.close();
  }
});

// A turn that ran out was told as going on once usage came back, also where nothing would send it
// on: no reset time (Pi, DeepSeek), or that setting off.
test('a turn that ran out says whether it goes on by itself once usage comes back', async () => {
  const driver = new FakeDriver();
  const host = await start(driver, [automation({ afterResetMs: 3_600_000 })]);
  try {
    const outOf = async (text: string, resetAt: string | null) => {
      await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text });
      const count = received.length;
      driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt } });
      await waitFor(() => received.slice(count).some(event => JSON.parse(event.body).type === 'turn.ended'));
      return received.slice(count).map(event => JSON.parse(event.body)).find(event => event.type === 'turn.ended').turn.resumes;
    };
    assert.equal(await outOf('甲', null), false, '没有恢复时间');
    assert.equal(await outOf('乙', new Date(Date.now() + 3_600_000).toISOString()), true, '排上了续跑');
    await host.extensions.configure('automation', { resumeOnLimit: false });
    assert.equal(await outOf('丙', new Date(Date.now() + 3_600_000).toISOString()), false, '开关关着');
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
    // Its delivery's own record says when the second try is over: done, without sending.
    await waitFor(() => host.store.taskByKey(asked.id)?.status === 'done', 20_000);
    assert.equal(of('request.opened').length, 1, '答过的请求不再发');
  } finally {
    await host.close();
  }
});

test('every event says which conversations the Live Activity follows: running, waiting with what it asks, ended unread', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '跑测试' });
    // Running, and no other event says so: a live event of its own.
    await waitFor(() => lives.length === 1);
    assert.deepEqual(lives[0]!.live.map(item => (item as { state: string }).state), ['running']);
    driver.latest.emit({
      type: 'request', nativeId: 'n1', respond: () => undefined,
      data: { request: 'permission', action: 'command', tool: 'Bash', input: { command: 'npm   test' }, canAllowForSession: false }
    });
    await waitFor(() => received.length === 1);
    const opened = JSON.parse(received[0]!.body);
    assert.equal(opened.request.summary, 'Bash');
    const [waiting] = opened.live;
    assert.equal(waiting.state, 'waiting');
    assert.deepEqual(waiting.requests.map((request: { summary: string; decisions: string[] }) => [request.summary, request.decisions]), [['npm test', ['allow', 'deny']]]);
    host.service.respond(waiting.requests[0].id, { decision: 'allow' }, { kind: 'user' });
    driver.latest.end();
    await waitFor(() => received.length === 2);
    const [done] = JSON.parse(received[1]!.body).live;
    assert.deepEqual([done.id, done.state, typeof done.endedAt], [sent.conversationId, 'done', 'string']);
    // Read: it leaves the summary.
    await host.service.update(sent.conversationId, { read: true });
    await waitFor(() => received.length === 3);
    assert.deepEqual(JSON.parse(received[2]!.body).live, []);
  } finally {
    await host.close();
  }
});

test('a project shows as one item, its name, the most pressing state of its conversations, running since the earliest; a chat shows as itself', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const project = join(directory.path, 'team-project');
    mkdirSync(project);
    const open = async (text: string, kind: 'project' | 'chat' = 'project') =>
      (await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'fake', kind, ...kind === 'project' ? { cwd: project } : {} }, text })).conversationId;
    const lead = await open('协调这一组');
    const leadSession = driver.latest;
    leadSession.end();
    host.service.setExtensionData(lead, 'relay', { role: '协调这一组', coordinator: true });
    const first = await open('界面');
    const firstSession = driver.latest;
    host.service.setExtensionData(first, 'relay', { role: '界面' });
    const second = await open('测试');
    const secondSession = driver.latest;
    host.service.setExtensionData(second, 'relay', { role: '测试' });
    const solo = await open('一个人', 'chat');
    const last = () => summaries.at(-1) ?? [];
    const projectItem = () => last().filter(item => item.project === project);
    // Two members running and the coordinator done: one item, the project's, running since the
    // first of them began; a tap opens the coordinator.
    await waitFor(() => projectItem().length === 1 && projectItem()[0]!.state === 'running' && last().some(item => item.id === solo));
    const firstStarted = host.store.latestTurn(first)!.createdAt;
    assert.deepEqual([projectItem()[0]!.title, projectItem()[0]!.id, projectItem()[0]!.startedAt], ['team-project', lead, firstStarted]);
    assert.equal(last().length, 2);
    assert.deepEqual(last().find(item => item.id === solo)!.project, null);
    // Going in it: the two members working (the coordinator is done), by their agent.
    assert.deepEqual(projectItem()[0]!.agents, ['fake', 'fake']);
    // A member asks: the project waits, with the command to allow, answered in that member's conversation.
    secondSession.emit({
      type: 'request', nativeId: 'n1', respond: () => undefined,
      data: { request: 'permission', action: 'command', tool: 'Bash', input: { command: 'npm test' }, canAllowForSession: false }
    });
    await waitFor(() => projectItem()[0]?.state === 'waiting');
    assert.deepEqual(projectItem()[0]!.requests!.map(request => [request.summary, request.conversation, request.title, request.action]),
      [['npm test', second, host.store.conversation(second)!.title, 'command']]);
    const requestId = host.store.pendingRequests(second)[0]!.id;
    host.service.respond(requestId, { decision: 'allow' }, { kind: 'user' });
    secondSession.end();
    firstSession.end('failed', { failure: { class: 'unknown', message: '测试没过' } });
    // Nothing runs or waits and one member failed: the project stopped, failed; nothing going.
    await waitFor(() => projectItem()[0]?.state === 'failed' && !projectItem()[0]!.requests);
    assert.deepEqual(projectItem()[0]!.agents, []);
  } finally {
    await host.close();
  }
});

test('a project whose conversation failed before another finished shows failed, and a tap opens the one that failed', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const project = join(directory.path, 'failed-then-done');
    mkdirSync(project);
    const open = async (text: string) => {
      const { conversationId } = await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: project }, text });
      return { id: conversationId, session: driver.latest };
    };
    const failed = await open('先失败');
    const finished = await open('后完成');
    failed.session.end('failed', { failure: { class: 'unknown', message: '没过' } });
    await waitFor(() => (summaries.at(-1) ?? []).some(item => item.project === project && item.state === 'running'));
    await new Promise(resolve => setTimeout(resolve, 5));
    finished.session.end();
    const item = () => (summaries.at(-1) ?? []).find(entry => entry.project === project);
    await waitFor(() => item()?.state === 'failed');
    const ended = (id: string) => { const turn = host.store.latestTurn(id)!; return new Date(Date.parse(turn.createdAt) + turn.durationMs!).toISOString(); };
    assert.ok(ended(failed.id) < ended(finished.id));
    assert.deepEqual([item()!.id, item()!.endedAt], [failed.id, ended(failed.id)]);
  } finally {
    await host.close();
  }
});

test('the live summary orders work going on before what stopped, as the push service does, so the cut to eight keeps it', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const open = async (text: string) => {
      const { conversationId } = await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text });
      return { id: conversationId, session: driver.latest };
    };
    const failed = await open('先失败');
    failed.session.end('failed', { failure: { class: 'unknown', message: '没过' } });
    const running = await open('还在跑');
    await waitFor(() => (summaries.at(-1) ?? []).length === 2);
    assert.deepEqual(summaries.at(-1)!.map(item => [item.id, item.state]), [[running.id, 'running'], [failed.id, 'failed']]);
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
    // The phone comes into each host by its certificate and tells each its push key, as on connecting.
    const phone = deviceCertificate(owner, { name: '测试手机' });
    for (const host of hosts) {
      const { body } = await openSession(host.port, phone);
      const connection = await connect(host.port, body.token);
      await connection.call('webhooks.follow', { key: PHONE_KEY });
      connection.socket.close();
    }
    assert.deepEqual(hosts.map(host => phones(host)[phone.deviceId]), [PHONE_KEY, PHONE_KEY], '每台主机都给它发通知');

    // It leaves: the revocation reaches one host, which passes it on.
    const owners = await connect(a.port);
    await owners.call('machines.revoke', { revocation: revocation(a, phone.deviceId) });
    owners.socket.close();
    await waitFor(() => hosts.every(host => !phones(host)[phone.deviceId]), 10_000);
    for (const host of hosts) assert.equal((await openSession(host.port, phone)).status, 403, `${host.info.name} 不再认它`);
  } finally {
    for (const host of hosts) await host.close();
  }
});

test('a compaction the Host starts by itself is not followed, so it starts no activity; one the user sends is', async () => {
  const driver = new FakeDriver();
  const host = await start(driver);
  try {
    const { conversationId } = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '整理日志' });
    driver.latest.end();
    await host.service.update(conversationId, { read: true });
    await waitFor(() => received.some(event => JSON.parse(event.body).type === 'turn.ended') && (summaries.at(-1) ?? []).length === 0);
    const from = summaries.length;
    // Idle until the cache nearly lapsed: the Host compacts, quietly.
    await host.service.send({ requestId: 'r2', conversationId, from: { kind: 'extension', name: 'idle-compaction' }, text: '/compact', delivery: 'queue', quiet: true });
    await waitFor(() => host.store.conversation(conversationId)?.status === 'running');
    // Long enough for a change no event told to be posted (the debounce is 30 ms here).
    await new Promise(resolve => setTimeout(resolve, 150));
    driver.latest.end();
    await waitFor(() => received.filter(event => JSON.parse(event.body).type === 'turn.ended').length === 2);
    assert.deepEqual(summaries.slice(from).flat(), []);
    // The user's own compaction is work they asked for.
    await host.service.send({ requestId: 'r3', conversationId, from: { kind: 'user' }, text: '/compact', delivery: 'queue' });
    await waitFor(() => (summaries.at(-1) ?? []).some(item => item.id === conversationId && item.state === 'running'));
  } finally {
    await host.close();
  }
});

test('a turn a schedule, a follow-up or a wake-up starts is not followed, so it starts no activity; a request in it waits for the user', async () => {
  const driver = new FakeDriver();
  const host = await start(driver, [automation({ afterResetMs: 0, afterRestartMs: 0 })]);
  try {
    const { conversationId } = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '部署一下' });
    const session = driver.latest;
    const idOf = (text: string) => /Scheduled (\S+)/.exec(text)![1]!.replace(/:$/, '');
    const followUp = idOf((await callTool(session, 'schedule_followup', { minutes: 3, text: '看看部署好了没有' })).text);
    const schedule = idOf((await callTool(session, 'schedule_add', { text: '看一眼日志', everyMinutes: 60 })).text);
    session.end();
    await host.service.update(conversationId, { read: true });
    const last = () => summaries.at(-1) ?? [];
    await waitFor(() => received.some(event => JSON.parse(event.body).type === 'turn.ended') && last().length === 0);
    const from = summaries.length;
    const runs = async (id: string, text: string) => {
      const task = host.store.task(id)!;
      host.store.write(tx => tx.putTask({ ...task, dueAt: Date.now() }));
      host.tasks.schedule({ kind: 'x.none', dueAt: Date.now() + 3_600_000 });
      await waitFor(() => host.store.conversation(conversationId)?.status === 'running' && session.sent.at(-1)?.text === text);
    };
    // Long enough for a change no event told to be posted (the debounce is 30 ms here).
    const settle = () => new Promise(resolve => setTimeout(resolve, 150));
    const ended = (count: number) => waitFor(() => received.filter(event => JSON.parse(event.body).type === 'turn.ended').length === count);

    await runs(followUp, '看看部署好了没有');
    await settle();
    session.end();
    await ended(2);
    // The agent's own schedule asks to run a command: that is the user's to answer.
    await runs(schedule, '看一眼日志');
    session.emit({
      type: 'request', nativeId: 'n1', respond: () => undefined,
      data: { request: 'permission', action: 'command', tool: 'Bash', input: { command: 'tail log' }, canAllowForSession: false }
    });
    await waitFor(() => last().some(item => item.id === conversationId && item.state === 'waiting'));
    assert.deepEqual(last()[0]!.requests!.map(request => request.summary), ['tail log']);
    host.service.respond(host.store.pendingRequests(conversationId)[0]!.id, { decision: 'allow' }, { kind: 'user' });
    await waitFor(() => last().length === 0);
    // It ends with nothing but a wake-up set: the wake-up firing is the agent's own schedule.
    session.backgroundWork = true;
    session.wakeupsOnly = true;
    session.end();
    await ended(3);
    session.backgroundWork = false;
    session.wakeupsOnly = false;
    session.emit({ type: 'turnStarted' });
    assert.equal(host.store.latestTurn(conversationId)?.wakeup, true);
    await settle();
    session.end();
    await ended(4);
    await settle();
    assert.deepEqual(summaries.slice(from).flat().map(item => item.state).filter(state => state !== 'waiting'), [], '只在等批准时出现');

    // The user joins a follow-up's turn: it is theirs to follow.
    const again = idOf((await callTool(session, 'schedule_followup', { minutes: 3, text: '再看一次' })).text);
    await runs(again, '再看一次');
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId, text: '顺便看看日志', delivery: 'steer' });
    await waitFor(() => last().some(item => item.id === conversationId && item.state === 'running'));
    // A turn begun after work it left in the background is work going on, as before.
    session.backgroundWork = true;
    session.end();
    await ended(5);
    session.backgroundWork = false;
    session.emit({ type: 'turnStarted' });
    assert.equal(host.store.latestTurn(conversationId)?.wakeup, undefined);
    await waitFor(() => last().some(item => item.id === conversationId && item.state === 'running' && item.startedAt === host.store.latestTurn(conversationId)!.createdAt));
    session.end();
  } finally {
    await host.close();
  }
});

test('a plan reads on the Live Activity as its first line, without its markup', () => {
  const plan = (text: string) => requestSummary({ data: { request: 'plan', plan: text } } as never);
  assert.equal(plan('\n## **Retry** pushes per device\n\n- queue them'), 'Retry pushes per device');
  assert.equal(plan('1. Move the timer'), 'Move the timer');
  assert.equal(plan(''), '');
});
