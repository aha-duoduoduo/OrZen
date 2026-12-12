// End-to-end check of what a restart does to conversations that borrow the restarted Host's Claude
// Code (docs/host-updates.md): the real Claude Code, under the real launcher on a temporary runtime
// (e2e-launcher.ts), run by that Host for a second one here. It is told to stop, and comes back,
// while one conversation runs a command for another that waits for its answer, one waits for the
// user, one has just been stopped, one is done but for a subagent in the background; and as it
// closes, one is sent a message with a picture, and an answer comes for a conversation of its own.
// Each must end up as after a restart of its own Host. A few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/borrowed-restart-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost } from '../src/app.ts';
import type { Item } from '../src/contracts/records.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { FakeDriver, ownerKey, signedBy, upload } from '../test/helpers.ts';
import { connect, e2eConfig, redSquare, step } from './e2e-client.ts';
import { startLauncher } from './e2e-launcher.ts';

const CONTINUE = '继续刚才被中断的工作。';
const command = (word: string, seconds: number) => `node -e 'setTimeout(() => console.log("over"), ${seconds * 1000})' job-${word}`;

const launched = await startLauncher('borrowed', { environment: { ORZEN_DISABLED_EXTENSIONS: 'ucu,tunnel,keep-awake,titles', ORZEN_ONLY_AGENTS: 'claude-code' } });
const project = join(launched.temporary, 'project');
const team = join(launched.temporary, 'team');
const own = join(launched.temporary, 'own');
for (const folder of [project, team, own]) mkdirSync(folder);
const events = (name: string) => launched.lines.filter(line => line.includes(`"event":"${name}"`)).map(line => JSON.parse(line) as Record<string, any>);
const until = async <T>(check: () => T | null | undefined | false, label: string, timeoutMs = 180_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};

let { client } = await launched.reconnect(null);
const driver = new RemoteDriver({ runner: 'borrowed-e2e', environment: loginEnvironment(), log: () => undefined });
const scripted = new FakeDriver('scripted');
const second = await startHost({
  config: e2eConfig(join(launched.temporary, 'second'), project, launched.token, { hostName: 'second-e2e' }),
  log: () => undefined, agents: [driver, scripted], remote: { uses: driver }, extensions: [automation(), handoff(), relay()]
});
const app = await connect(second.port, launched.token);
const store = second.store;
const made: string[] = [];
const turns = (id: string) => store.conversationTurns(id);
const said = (id: string, kind = 'user') => store.conversationItems(id).filter(item => item.kind === kind && !item.parentId).map(item => String(item.data.text));
const idle = (id: string) => { const now = store.conversation(id); return now?.status === 'idle' && !store.runningTurn(id) && now; };
const start = async (text: string, { cwd = project, permissionMode = 'bypassPermissions', agent = 'claude-code' } = {}): Promise<string> => {
  const sent = await app.call('message.send', { requestId: randomUUID(), text, create: { agent, kind: 'project', cwd, ...(agent === 'claude-code' ? { model: 'haiku' } : {}), permissionMode: agent === 'claude-code' ? permissionMode : null } });
  made.push(sent.conversationId);
  return sent.conversationId;
};
let ownConversation = '';
try {
  const owner = ownerKey();
  const time = new Date().toISOString();
  const first = await client.call('machines.state');
  const here = second.machines.state();
  const certificate = (state: { hostId: string; name: string; key: string }) => signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: time });
  await client.call('machines.enroll', { owner: owner.key, certificate: certificate(first), machines: [{ hostId: here.hostId, name: here.name, routes: [], updatedAt: time }] });
  second.machines.enroll(owner.key, certificate(here), [{ hostId: first.hostId, name: first.name, routes: [`ws://127.0.0.1:${launched.port}`], updatedAt: time }]);
  await until(() => second.machines.find('borrowed-e2e')?.online, '两台主机连上');

  step('另一台主机的五个对话借用这里的 Claude Code，各到一种状态');
  const member = await start('Reply with the single word READY.', { cwd: team });
  const idling = await start('Reply with the single word READY.');
  await until(() => idle(member) && idle(idling), '两个对话空闲');
  const asker = await start(`Call the conversation_send tool once, with to "${member}" and this text: "Run this shell command in the foreground and wait until it ends: ${command('member', 25)} . Then reply with the single word MEMBERDONE." Then end your turn without doing anything else.`, { cwd: team });
  const question = await start(`Run exactly this shell command: ${command('question', 5)}`, { permissionMode: 'default' });
  const stopped = await start(`Run exactly this shell command in the foreground and wait until it ends: ${command('stopped', 120)}`);
  const background = await start(`Use the Agent tool (subagent) with run_in_background set to true, once, with this prompt: "Run this shell command in the foreground and wait until it ends: ${command('background', 100)} . Then reply OVER." As soon as it is started, reply with the single word STARTED and end your turn.`);
  // A conversation of the first Host's own asks one of the second's, whose agent is scripted.
  const answerer = await start('等着', { agent: 'scripted' });
  scripted.latest.end();
  ownConversation = (await client.call('message.send', {
    requestId: randomUUID(), create: { agent: 'claude-code', kind: 'project', cwd: own, model: 'haiku', permissionMode: 'bypassPermissions' },
    text: `Call the conversation_send tool once, with to "${answerer}", machine "second-e2e" and text "PING". Then end your turn. When its answer comes to you later, reply with the single word HEARD.`
  })).conversationId;

  await until(() => said(member).length > 1 && store.runningTurn(member) && store.conversationItems(member).some(item => item.kind === 'command' && item.status === 'running'), '成员在运行命令');
  await until(() => idle(asker), '提问的对话在等回答');
  await until(() => store.pendingRequests(question).length, '有一个在等授权');
  await until(() => store.conversationItems(stopped).some(item => item.kind === 'command' && item.status === 'running'), '要停止的在运行命令');
  await until(() => idle(background) && store.conversation(background)?.continues === 'background', '后台子代理在工作');
  await until(() => scripted.latest.sent.some(input => input.text === 'PING'), '收到这台主机的提问');
  const history = async () => (await client.call('conversation.history', { id: ownConversation, before: 1_000_000 })).items as Item[];
  for (; !(await history()).some(item => item.kind === 'x.relay.sent');) await new Promise(resolve => setTimeout(resolve, 200));

  step('重启被借用的主机：关闭途中停止一个、发一条带图的消息、送回一条回答');
  const child = events('launcher.child.started').at(-1)!;
  const picture = await upload(second.port, 'square.png', 'image/png', redSquare(), { token: launched.token });
  client.socket.close();
  process.kill(child.pid, 'SIGTERM');
  await until(() => events('host.stopping').length, '开始关闭');
  const closing = Date.now();
  const stopping = app.call('turn.interrupt', { conversationId: stopped });
  const late = app.call('message.send', { requestId: randomUUID(), conversationId: idling, text: 'What colour is the picture? Reply with the single word, in English, capitals.', attachmentIds: [picture.id] });
  scripted.latest.emit({ type: 'item', nativeId: 'pong', kind: 'assistant', status: 'completed', data: { text: 'PONG' } });
  scripted.latest.end();
  await until(() => events('launcher.child.started').length > 1, '启动器重新启动主机');
  console.log(`  关闭用了 ${Date.parse(events('launcher.child.started')[1]!.time) - closing} 毫秒；没按时做完的步骤：${events('host.close.step.failed').map(entry => entry.step).join('、') || '无'}`);
  ({ client } = await launched.reconnect(null));
  await Promise.all([stopping, late]);

  step('运行中：自动接着做，提问的对话只收到最后的回答');
  await until(() => said(asker).slice(1).some(text => text.includes('MEMBERDONE')), '提问的对话收到回答');
  await until(() => idle(member), '成员做完');
  assert.deepEqual(turns(member).map(turn => [turn.status, turn.failure?.class ?? null]), [['completed', null], ['failed', 'host_restart'], ['completed', null]]);
  assert.equal(said(member).at(-1), CONTINUE);
  assert.equal(said(asker).length, 2, said(asker).join(' | '));

  step('等用户回答：留给用户');
  assert.deepEqual([store.turnItems(turns(question)[0]!.id, 'request')[0]?.status, turns(question).length], ['expired', 1]);

  step('刚点停止：停在那里');
  assert.deepEqual(turns(stopped).map(turn => turn.status), ['interrupted']);

  step('后台子代理：接着处理');
  await until(() => said(background).some(text => text.includes('后台运行的这些工作被中断了')), '告诉它后台工作断了');

  step('关闭途中发来的消息：照原文连图片处理，只处理一次');
  await until(() => idle(idling), '答完');
  assert.equal(turns(idling).length, 2);
  assert.match(said(idling, 'assistant').at(-1) ?? '', /RED/i);

  step('关闭途中送回的回答：补上，只有一次');
  for (const deadline = Date.now() + 60_000; ;) {
    if ((await history()).some(item => item.kind === 'assistant' && /HEARD/.test(String(item.data.text)))) break;
    if (Date.now() > deadline) throw new Error('那个对话没有处理回答');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const items = await history();
  assert.equal(items.filter(item => item.kind === 'user' && item.data.text === 'PONG').length, 1);
  assert.equal(items.find(item => item.kind === 'x.relay.sent')?.status, 'completed');
  assert.deepEqual(store.state('relay', '', 'outbox') ?? [], []);
  console.log('\n✓ 全部通过');
} catch (error) {
  for (const id of made) console.error(`${store.conversation(id)?.title.slice(0, 30)}：${turns(id).map(turn => `${turn.status} ${turn.failure?.class ?? ''} ${turn.failure?.message ?? ''}`).join('；')}`);
  console.error(launched.lines.filter(line => /launcher\.|host\.|agent\.|failed/.test(line)).slice(-30).join('\n').slice(0, 6_000));
  throw error;
} finally {
  // Their native sessions go with them.
  for (const id of made) {
    await app.call('turn.interrupt', { conversationId: id }).catch(() => undefined);
    await until(() => idle(id), '停下', 20_000).catch(() => undefined);
    await app.call('conversation.delete', { id }).catch(error => console.error(`  没有删掉：${error.message}`));
  }
  if (ownConversation) {
    await client.call('turn.interrupt', { conversationId: ownConversation }).catch(() => undefined);
    await client.call('conversation.delete', { id: ownConversation }).catch(error => console.error(`  没有删掉：${error.message}`));
  }
  app.socket.close();
  client.socket.close();
  await second.close();
  await launched.stop();
}
