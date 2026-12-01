import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { standing } from '../src/extensions/relay/directory.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

// The coordinator changes what a member runs on (`team_set_agent`), and a role handed over goes
// on with other settings when asked.

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  claude.models = [
    { id: 'default', name: 'Default', efforts: ['low', 'high', 'max'], default: true, runs: 'opus', defaultEffort: 'high' },
    { id: 'opus', name: 'Opus', efforts: ['low', 'high', 'max'] },
    { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] },
    { id: 'haiku', name: 'Haiku', efforts: [] }
  ];
  codex = new FakeDriver('codex');
  codex.models = [{ id: 'gpt', name: 'GPT', efforts: ['medium', 'xhigh'], default: true }];
  codex.capabilities.history = true;
  host = await testHost(directory.path, [claude, codex], [relay(), handoff()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const project = (name: string) => {
  const path = `${directory.path}/${name}`;
  mkdirSync(path, { recursive: true });
  return path;
};
const open = async (agent: string, name: string, text: string, extra: { model?: string; effort?: string } = {}) => {
  const sent = await host.service.send({ requestId: `${name}:${text}`, from: { kind: 'user' }, create: { agent, kind: 'project', cwd: project(name), ...extra }, text });
  const driver = agent === 'claude' ? claude : codex;
  return { id: sent.conversationId, session: driver.latest };
};
const call = async (session: FakeSession, name: string, args: Record<string, unknown> = {}) => {
  const result = await callTool(session, name, args);
  assert.equal(result.isError, false, result.text);
  return result.text;
};
const refused = async (session: FakeSession, name: string, args: Record<string, unknown>) => {
  const result = await callTool(session, name, args);
  assert.equal(result.isError, true, result.text);
  return result.text;
};
const conversation = (id: string) => host.store.conversation(id)!;
const lines = (id: string) => host.store.recentItems(id, 50).filter(item => item.kind === 'x.relay.settings');
const answer = (session: FakeSession, text: string) => {
  session.emit({ type: 'item', nativeId: `a${session.sent.length}`, kind: 'assistant', status: 'completed', data: { text } });
  session.end();
};

/// A coordinator and a member of one project, each idle.
const team = async (memberAgent = 'claude', extra: { model?: string; effort?: string } = {}) => {
  const lead = await open('claude', 'ifn', '协调');
  const member = await open(memberAgent, 'ifn', '网页', extra);
  answer(member.session, '好的');
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: member.id, role: '网页' });
  return { lead, member };
};

test('the coordinator changes a member\'s model and effort, which hold from its next turn, and the member shows who changed them', async () => {
  const { lead, member } = await team('claude', { model: 'opus', effort: 'low' });
  const said = await call(lead.session, 'team_set_agent', { conversation: '网页', model: 'Sonnet', effort: 'HIGH' });
  assert.match(said, /runs on Fake claude · Sonnet · high from its next turn; it ran on Fake claude · Opus · low/);
  assert.deepEqual([conversation(member.id).agent, conversation(member.id).model, conversation(member.id).effort], ['claude', 'sonnet', 'high']);
  // The open session takes them now, as when the user picks them in the app.
  assert.deepEqual(member.session.updates.at(-1), { model: 'sonnet', effort: 'high' });

  const [line] = lines(member.id);
  assert.equal(line?.turnId, null);
  assert.equal(line?.data.text, '把模型从 Opus 改成 Sonnet，思考强度从低改成高');
  assert.deepEqual([line?.data.by, line?.data.byTitle], [lead.id, '协调']);
  assert.deepEqual(line?.data.before, { agent: 'claude', model: 'opus', effort: 'low' });

  // A model that does not take the effort it had goes back to its default; the default is said so.
  await call(lead.session, 'team_set_agent', { conversation: member.id, effort: 'max', model: 'opus' });
  await call(lead.session, 'team_set_agent', { conversation: member.id, model: 'default' });
  assert.equal(lines(member.id).at(-1)?.data.text, '把模型从 Opus 改成 默认（Opus）');
  await call(lead.session, 'team_set_agent', { conversation: member.id, model: 'sonnet' });
  assert.equal(conversation(member.id).effort, null);
  assert.equal(lines(member.id).at(-1)?.data.text, '把模型从 默认（Opus） 改成 Sonnet，思考强度从最高改成默认');
  assert.match(await call(lead.session, 'team_set_agent', { conversation: member.id, model: 'sonnet' }), /already runs on/);
});

test('a change while the member runs a turn waits for that turn to end, and another agent takes the history', async () => {
  const { lead, member } = await team();
  await host.service.send({ requestId: 'busy', from: { kind: 'user' }, conversationId: member.id, text: '继续做' });
  const running = claude.latest;
  assert.equal(host.store.latestTurn(member.id)?.status, 'running');

  const said = await call(lead.session, 'team_set_agent', { conversation: member.id, effort: 'max' });
  assert.match(said, /once the turn it is running ends/);
  assert.equal(running.updates.length, 0);
  answer(running, '做完了');
  await waitFor(() => running.updates.some(update => update.effort === 'max'));
  assert.equal(running.interrupted, 0);

  await host.service.send({ requestId: 'busy2', from: { kind: 'user' }, conversationId: member.id, text: '再做一件' });
  const second = claude.latest;
  assert.match(await call(lead.session, 'team_set_agent', { conversation: member.id, agent: 'Fake codex', effort: 'xhigh' }), /The new agent gets the conversation's history/);
  assert.equal(second.closed, false, 'the running turn goes on');
  assert.deepEqual([conversation(member.id).agent, conversation(member.id).model, conversation(member.id).effort], ['codex', null, 'xhigh']);
  // A model by the one it runs, as the apps name it.
  assert.equal(lines(member.id).at(-1)?.data.text, '把 Fake claude · Opus · 最高 换成 Fake codex · GPT · 超高');
  answer(second, '也做完了');

  await host.service.send({ requestId: 'after', from: { kind: 'user' }, conversationId: member.id, text: '换你来' });
  const taken = await waitFor(() => codex.sessions.find(session => session.options.history?.length));
  const written = JSON.stringify(taken.options.history);
  assert.match(written, /做完了/);
  assert.match(written, /也做完了/);
  assert.equal(taken.sent.at(-1)?.text, '换你来');
  assert.equal(taken.options.effort, 'xhigh');
});

test('values this machine\'s agents do not have, calls not from the coordinator and conversations it does not lead are refused', async () => {
  const { lead, member } = await team();
  const other = await open('codex', 'elsewhere', '别处');
  answer(other.session, '好');

  assert.match(await refused(lead.session, 'team_set_agent', { conversation: member.id, agent: 'gemini' }), /No agent "gemini".*claude \(Fake claude\), codex \(Fake codex\)/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: member.id, model: 'gpt' }), /no model "gpt".*default \(efforts low, high, max\), opus.*haiku/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: member.id, model: 'sonnet', effort: 'max' }), /Sonnet takes the efforts low, high, not "max"/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: member.id, model: 'haiku', effort: 'low' }), /Haiku takes no effort/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: member.id }), /Give the agent, model or effort/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: lead.id, model: 'sonnet' }), /the user changes what it runs on/);
  assert.match(await refused(lead.session, 'team_set_agent', { conversation: other.id, effort: 'medium' }), /not a conversation of this project/);
  assert.match(await refused(member.session, 'team_set_agent', { conversation: lead.id, model: 'sonnet' }), /Only the project's coordinator/);
  assert.equal(conversation(member.id).model, null);
  assert.equal(lines(member.id).length, 0);
});

test('a role handed over goes to a new conversation on the agent, model and effort asked for, or on the same', async () => {
  const { member } = await team('claude', { model: 'opus', effort: 'max' });
  await host.service.send({ requestId: 'long', from: { kind: 'user' }, conversationId: member.id, text: '交给新对话' });
  assert.match(await refused(claude.latest, 'role_handover', { summary: '接着做', model: 'sonnet', effort: 'max' }), /Sonnet takes the efforts low, high/);

  const said = await call(claude.latest, 'role_handover', { summary: '接着做网页', agent: 'codex', effort: 'medium' });
  assert.match(said, /on Fake codex · GPT · medium/);
  const reached = host.store.conversations().find(entry => entry.id !== member.id && entry.title === '网页' && !entry.archivedAt)!;
  assert.deepEqual([reached.agent, reached.model, reached.effort], ['codex', null, 'medium']);
  assert.equal(codex.latest.sent[0]?.text.startsWith('接着做网页'), true);
  answer(claude.sessions.find(session => session.sent.some(input => input.text === '交给新对话'))!, '交好了');
  await waitFor(() => conversation(member.id).archivedAt);
});

test('a role handed over runs with high effort unless another is asked for, not the effort it had', async () => {
  const { member } = await team('claude', { model: 'opus', effort: 'max' });
  await host.service.send({ requestId: 'long', from: { kind: 'user' }, conversationId: member.id, text: '交给新对话' });
  assert.match(await call(claude.latest, 'role_handover', { summary: '接着做网页', model: 'opus' }), /on Fake claude · Opus · high/);
  const reached = host.store.conversations().find(entry => entry.id !== member.id && entry.title === '网页' && !entry.archivedAt)!;
  assert.deepEqual([reached.model, reached.effort], ['opus', 'high']);
  answer(claude.sessions.find(session => session.sent.some(input => input.text === '交给新对话'))!, '交好了');
  await waitFor(() => conversation(member.id).archivedAt);
});

test('a role handed over keeps the effort asked for, also when it is the one it had', async () => {
  const { member } = await team('claude', { model: 'opus', effort: 'max' });
  await host.service.send({ requestId: 'long', from: { kind: 'user' }, conversationId: member.id, text: '交给新对话' });
  assert.match(await call(claude.latest, 'role_handover', { summary: '接着做网页', effort: 'max' }), /on Fake claude · Opus · max/);
  const reached = host.store.conversations().find(entry => entry.id !== member.id && entry.title === '网页' && !entry.archivedAt)!;
  assert.deepEqual([reached.model, reached.effort], ['opus', 'max']);
  answer(claude.sessions.find(session => session.sent.some(input => input.text === '交给新对话'))!, '交好了');
  await waitFor(() => conversation(member.id).archivedAt);
});

test('a conversation made the coordinator with no name is named after its project, as the setting says', async () => {
  const first = await open('claude', 'ifn', '一');
  answer(first.session, '好的');
  await call(first.session, 'team_set_role', { coordinator: true });
  assert.deepEqual([conversation(first.id).title, standing(conversation(first.id))], ['ifn 协调', { role: 'ifn 协调', coordinator: true }]);
  host.extensions.configure('relay', { coordinatorName: 'project' });
  const second = await open('claude', 'ifn', '二');
  answer(second.session, '好的');
  await call(second.session, 'team_set_role', { coordinator: true });
  assert.deepEqual([conversation(second.id).title, standing(conversation(second.id))?.coordinator], ['ifn', true]);
});
