import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

// A coordinator gives a role a new question with its context compacted first (task ad9dbb11).

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver('claude');
  host = await testHost(directory.path, [driver], [relay()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const cwd = () => {
  const path = `${directory.path}/ifn`;
  mkdirSync(path, { recursive: true });
  return path;
};
const open = async (text: string) => {
  const sent = await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'claude', kind: 'project', cwd: cwd() }, text });
  return { id: sent.conversationId, session: driver.latest };
};
const call = async (session: FakeSession, name: string, args: Record<string, unknown>) => {
  const result = await callTool(session, name, args);
  assert.equal(result.isError, false, result.text);
  return result.text;
};
const texts = (session: FakeSession) => session.sent.map(input => input.text);

/// A coordinator and a role that has answered once, both idle.
const team = async () => {
  const lead = await open('协调');
  const role = await open('网页');
  role.session.end();
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: role.id, role: '网页' });
  return { lead, role };
};

test('a new question goes after the role\'s context is compacted, keeping what the coordinator says', async () => {
  const { lead, role } = await team();
  const said = await call(lead.session, 'conversation_send', { to: '网页', text: '换一个问题：做电视版', compact: '保留接口约定' });
  assert.match(said, /compacted first/);
  await waitFor(() => texts(role.session).includes('/compact 保留接口约定'));
  // The question waits behind the compaction, not in it.
  assert.deepEqual(texts(role.session), ['网页', '/compact 保留接口约定']);
  role.session.end();
  await waitFor(() => texts(role.session).at(-1) === '换一个问题：做电视版');
  role.session.end();
  await waitFor(() => host.store.latestTurn(role.id)?.status === 'completed');

  // Asked while the role works: behind that turn and the compaction, nothing joining the turn.
  await host.service.send({ requestId: 'busy', from: { kind: 'user' }, conversationId: role.id, text: '再做一件' });
  await call(lead.session, 'team_task_add', { title: '做手机版', for: '网页', compact: 'yes' });
  assert.equal(role.session.steered.length, 0);
  role.session.end();
  await waitFor(() => texts(role.session).at(-1) === '/compact');
  role.session.end();
  await waitFor(() => texts(role.session).at(-1)?.startsWith('任务 '));
});

test('one with nothing to compact yet takes the question as usual, and only the coordinator asks for it', async () => {
  const lead = await open('协调');
  const role = await open('新角色');
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: role.id, role: '新角色' });
  // Its first turn is still running: no turn of its own has ended yet.
  const said = await call(lead.session, 'conversation_send', { to: role.id, text: '先看这个', compact: 'yes' });
  assert.match(said, /It was not compacted: /);
  assert.equal(role.session.steered.at(-1)?.text, '先看这个');

  const refused = await callTool(role.session, 'conversation_send', { to: lead.id, text: '你也压缩一下', compact: 'yes' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Only the project's coordinator/);
  assert.equal((await callTool(lead.session, 'conversation_send', { to: lead.id, text: '自己', compact: 'yes' })).isError, true);
  assert.equal((await callTool(role.session, 'team_task_add', { title: '派给协调', for: lead.id, compact: 'yes' })).isError, true);
});
