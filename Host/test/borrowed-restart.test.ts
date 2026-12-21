import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { callTool, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, upload, waitFor } from './helpers.ts';

// The machine whose Claude Code a conversation borrows restarts under it: what happens then is what
// happens when this machine restarts (2026-12-12 review of the closing Host).

const CONTINUE = '继续刚才被中断的工作。';
const user = { kind: 'user' as const };
let directory: ReturnType<typeof temporaryDirectory>;
let lender: Host;
let borrower: Host;
let claude: FakeDriver;
let restart: () => Promise<void>;
let closeLender: () => Promise<void>;
let openLender: () => Promise<void>;

beforeEach(async () => {
  directory = temporaryDirectory();
  const config = await machineConfig(join(directory.path, 'lender'), 'Mac');
  openLender = async () => {
    claude = new FakeDriver('claude-code');
    Object.assign(claude.capabilities, { history: true });
    lender = await startHost({ config, agents: [claude], remote: { runs: [claude] }, log: () => undefined, version: packageVersion() });
  };
  closeLender = () => lender.close();
  restart = async () => { await closeLender(); await openLender(); };
  await openLender();
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment: async () => process.env, log: () => undefined });
  borrower = await startHost({
    config: await machineConfig(join(directory.path, 'borrower'), 'HK'), agents: [driver], remote: { uses: [driver] },
    extensions: [automation({ afterRestartMs: 300 }), handoff(), relay()], log: () => undefined, version: packageVersion()
  });
  enrollMachines([lender, borrower]);
  await waitFor(() => borrower.machines.find('Mac')?.online, 10_000);
});
afterEach(async () => {
  await borrower.close();
  await lender.close();
  directory.remove();
});

const project = (name: string) => {
  const cwd = join(directory.path, name);
  mkdirSync(cwd, { recursive: true });
  return { agent: 'claude-code', kind: 'project' as const, cwd };
};
const start = (text: string, name = 'p') => borrower.service.send({ requestId: crypto.randomUUID(), from: user, create: project(name), text });
const turns = (id: string) => borrower.store.conversationTurns(id);
const settled = () => new Promise(resolve => setTimeout(resolve, 900));
const texts = () => claude.sessions.flatMap(session => session.sent.map(input => input.text));

test('a question the restart took with it is left for the user, and nothing goes on by itself', { timeout: 30_000 }, async () => {
  const sent = await start('问我');
  claude.latest.emit({ type: 'request', nativeId: 'q', respond: () => {}, data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: false } });
  await waitFor(() => borrower.store.pendingRequests(sent.conversationId).length);
  await restart();
  await waitFor(() => borrower.store.turn(sent.turnId)?.status === 'failed', 10_000);
  await settled();
  assert.equal(borrower.store.turnItems(sent.turnId, 'request')[0]?.status, 'expired');
  assert.equal(turns(sent.conversationId).length, 1);
});

test('a turn the user stopped while the machine was restarting ends as stopped', { timeout: 30_000 }, async () => {
  const sent = await start('做事');
  claude.latest.interrupt = () => new Promise(() => undefined);
  const stopping = borrower.service.interrupt(sent.conversationId, user);
  await restart();
  await stopping;
  await waitFor(() => borrower.store.turn(sent.turnId)?.status !== 'running', 10_000);
  await settled();
  assert.equal(borrower.store.turn(sent.turnId)?.status, 'interrupted');
  assert.equal(turns(sent.conversationId).length, 1);
});

test('work left in the background is taken up again', { timeout: 30_000 }, async () => {
  const sent = await start('后台做');
  claude.latest.emit({ type: 'item', nativeId: 't', kind: 'subagent', status: 'running', data: { description: '跑完整测试', background: true } });
  claude.latest.emit({ type: 'info', background: true });
  claude.latest.end();
  await waitFor(() => borrower.store.conversation(sent.conversationId)?.continues === 'background');
  await restart();
  await waitFor(() => texts().some(text => /后台运行的这些工作被中断了[\s\S]*跑完整测试/.test(text)), 10_000);
});

test('the conversation that asked hears only the answer, not that the turn was cut', { timeout: 30_000 }, async () => {
  const member = await start('成员', 'other');
  claude.latest.end();
  const asker = await start('协调');
  const asking = claude.latest;
  const sent = await callTool(asking, 'conversation_send', { to: member.conversationId, text: '做一件事' });
  assert.equal(sent.isError, false, sent.text);
  asking.end();
  await waitFor(() => borrower.store.runningTurn(member.conversationId));
  await restart();
  await waitFor(() => texts().includes(CONTINUE), 10_000);
  const answering = claude.latest;
  answering.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '做好了' } });
  answering.end();
  await waitFor(() => texts().includes('做好了'), 10_000);
  const heard = borrower.store.conversationItems(asker.conversationId).filter(item => item.kind === 'user').map(item => item.data.text);
  assert.deepEqual(heard, ['协调', '做好了']);
});

test('a message that comes while the machine closes goes to its next Claude Code as it was, with its files', { timeout: 30_000 }, async () => {
  const sent = await start('第一句');
  claude.latest.end();
  await waitFor(() => borrower.store.conversation(sent.conversationId)?.status === 'idle');
  let release = () => {};
  const closed = new Promise<void>(resolve => { release = resolve; });
  claude.latest.close = () => closed;
  const closing = closeLender();
  const picture = await upload(borrower.port, 'shot.png', 'image/png', Buffer.from('png-bytes'));
  const second = borrower.service.send({ requestId: 'second', from: user, conversationId: sent.conversationId, text: '第二句', attachmentIds: [picture.id] });
  await new Promise(resolve => setTimeout(resolve, 200));
  release();
  await closing;
  await openLender();
  const result = await second;
  assert.equal(borrower.store.turn(result.turnId)?.status, 'running');
  const given = await waitFor(() => claude.sessions.flatMap(session => session.sent).find(input => input.text === '第二句'), 10_000);
  assert.equal(given.attachments[0]?.name, 'shot.png');
  await settled();
  assert.deepEqual(texts(), ['第二句']);
  assert.equal(turns(sent.conversationId).length, 2);
});

test('while the machine stays away, the conversation can be stopped, set to another model and archived, and the message is not lost', { timeout: 30_000 }, async () => {
  const sent = await start('第一句');
  claude.latest.end();
  await waitFor(() => borrower.store.conversation(sent.conversationId)?.status === 'idle');
  const close = claude.latest;
  let release = () => {};
  close.close = () => new Promise<void>(resolve => { release = resolve; });
  const closing = closeLender();
  const second = borrower.service.send({ requestId: 'second', from: user, conversationId: sent.conversationId, text: '第二句' });
  await waitFor(() => borrower.store.runningTurn(sent.conversationId));
  const within = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('卡住了')), 2_000).unref())]);
  await within(borrower.service.update(sent.conversationId, { model: 'small' }));
  void borrower.service.interrupt(sent.conversationId, user);
  await within(second);
  assert.equal(turns(sent.conversationId).at(-1)?.status, 'interrupted');
  release();
  await closing;
  await within(borrower.service.update(sent.conversationId, { archived: true }));
  await borrower.service.update(sent.conversationId, { archived: false });
  await openLender();
  await waitFor(() => borrower.machines.find('Mac')?.online, 10_000);
  await borrower.service.send({ requestId: 'third', from: user, conversationId: sent.conversationId, text: '第三句' });
  const given = JSON.stringify([claude.latest.options.history ?? [], claude.latest.sent]);
  assert.match(given, /第二句/, '没交出去的那条，下一轮 Agent 看得到');
});
