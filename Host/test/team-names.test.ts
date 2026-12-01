import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  host = await testHost(directory.path, [claude], [relay()]);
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
const open = async (name: string, text: string) => {
  const sent = await host.service.send({ requestId: `${name}:${text}`, from: { kind: 'user' }, create: { agent: 'claude', kind: 'project', cwd: project(name) }, text });
  const session = claude.latest;
  return { id: sent.conversationId, session };
};
const call = async (session: FakeSession, name: string, args: Record<string, unknown> = {}) => {
  const result = await callTool(session, name, args);
  assert.equal(result.isError, false, result.text);
  return result.text;
};
const conversation = (id: string) => host.store.conversation(id)!;
const kept = (id: string) => conversation(id).ext.relay as { role?: string; duty?: string; coordinator?: boolean } | undefined;

test("a role is the conversation's name, as a model names it, and follows the user's renaming", async () => {
  const lead = await open('ifn', '组织团队');
  const web = await open('ifn', '网页卡顿那个问题看一下');
  web.session.end();
  await call(lead.session, 'team_set_role', { conversation: web.id, role: '网页播放', duty: '网页播放器与每日巡检' });
  assert.deepEqual([conversation(web.id).title, conversation(web.id).titleSource], ['网页播放', 'generated']);
  assert.deepEqual(kept(web.id), { role: '网页播放', duty: '网页播放器与每日巡检' });
  // The old name still finds it.
  await host.service.update(web.id, { title: '网页卡顿' });
  await call(lead.session, 'team_set_role', { conversation: '网页卡顿', role: '网页播放', duty: '网页播放器、巡检与发版' });
  await host.service.update(web.id, { title: '网页与巡检' });
  await waitFor(() => kept(web.id)?.role === '网页与巡检');
  assert.equal(kept(web.id)?.duty, '网页播放器、巡检与发版');

  // Renamed by the user just before a role is given: the role names it, and stays.
  const app = await open('ifn', '安卓卡顿');
  app.session.end();
  await host.service.update(app.id, { title: 'App 卡顿优化' });
  await call(lead.session, 'team_set_role', { conversation: app.id, role: 'Android 播放内核' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([conversation(app.id).title, kept(app.id)?.role], ['Android 播放内核', 'Android 播放内核']);

  // A role written with what it covers is split, as agents write them.
  const promo = await open('ifn', '推广');
  promo.session.end();
  await call(lead.session, 'team_set_role', { conversation: promo.id, role: 'App 安装与推广（安装量、留存、推广页）' });
  assert.deepEqual([conversation(promo.id).title, kept(promo.id)], ['App 安装与推广', { role: 'App 安装与推广', duty: 'App 安装与推广（安装量、留存、推广页）' }]);

  // The coordinator is first, in the list as in the panel.
  await call(lead.session, 'team_set_role', { role: '管理任务板', coordinator: true });
  const listed = JSON.parse(await call(web.session, 'project_conversations')).projects[0].conversations;
  assert.equal(listed[0].conversationId, lead.id);
});

test('roles written before were named once: the name before a colon or bracket, a coordinator without the word', async () => {
  const lead = await open('mopu', '整理团队');
  const core = await open('mopu', '内核');
  const setOld = (id: string, value: unknown) => host.service.setExtensionData(id, 'relay', value);
  setOld(lead.id, { role: '协调者：分派任务、维护任务看板', coordinator: true });
  setOld(core.id, { role: '播放内核与音频：APP 内核、FFmpeg 构建' });
  await host.close();
  host = await testHost(directory.path, [claude], [relay()]);
  await waitFor(() => conversation(core.id).title === '播放内核与音频');
  assert.deepEqual(kept(core.id), { role: '播放内核与音频', duty: '播放内核与音频：APP 内核、FFmpeg 构建' });
  assert.equal(conversation(lead.id).title, '分派任务');
  assert.deepEqual(kept(lead.id), { role: '分派任务', duty: '分派任务、维护任务看板', coordinator: true });
});

test("work for another project goes to its coordinator, which hears what it was meant for", async () => {
  const lead = await open('ifn', '协调');
  await call(lead.session, 'team_set_role', { role: '管理任务板', coordinator: true });
  const member = await open('ifn', '安卓');
  member.session.end();
  await call(lead.session, 'team_set_role', { conversation: member.id, role: 'Android 应用' });
  lead.session.end();
  const outside = await open('site', '官网');

  const sent = await call(outside.session, 'conversation_send', { text: '下载页要改链接', to: 'Android 应用' });
  assert.match(sent, /has a coordinator, so it went to it instead of conversation "Android 应用"/);
  const told = await waitFor(() => claude.sessions.flatMap(session => session.sent).find(input => input.text === '下载页要改链接'));
  assert.ok(told.context.some(text => /It was meant for conversation "Android 应用" in your project/.test(text)));
  assert.equal(host.store.latestTurn(lead.id)?.input.text, '下载页要改链接');

  const fresh = await call(outside.session, 'conversation_send', { text: '做个新功能', project: project('ifn'), role: '新功能' });
  assert.match(fresh, /instead of a new conversation "新功能"/);
  assert.equal(host.store.conversations().filter(entry => entry.cwd === project('ifn')).length, 2, '没有新开对话');
  // Within its own project a conversation writes to whom it means.
  member.session.end();
  await call(member.session, 'conversation_send', { text: '同项目直接发', to: '管理任务板' });
});
