// End-to-end check of updating the Host while it runs, with no agent, on a temporary runtime
// (e2e-launcher.ts). It updates to a copy that changes only an extension, which the Host takes on
// without a restart; to a copy that changes the kernel, which the launcher switches to; and to a
// copy that adds a migration and fails before it is prepared, after which the launcher goes back
// with the database as it was.
//
//   node --disable-warning=ExperimentalWarning scripts/update-e2e.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { step } from './e2e-client.ts';
import { startLauncher } from './e2e-launcher.ts';

const { data, port, lines, state, reconnect, update, useVariant, stop } = await startLauncher('update');

try {
  let { client, hello } = await reconnect(null);
  assert.equal(hello.update, null);
  assert.equal(hello.updates, true, '在启动器下且有更新来源');
  console.log(`  Host ${hello.host.version} 已提交，当前版本 ${state().current}`);

  step('只改了扩展的版本：不重启，换上新的扩展');
  const starts = () => lines.filter(line => line.includes('"launcher.child.started"')).length;
  const startsBefore = starts();
  useVariant('extension-only', [['src/extensions/titles/index.ts', "description: '用模型给新对话起标题'", "description: 'update-e2e 换上的标题扩展'"]]);
  const hot = await update(client);
  assert.ok(hot.done, '没有断开连接');
  assert.equal(hot.done.outcome.result, 'committed');
  assert.equal(hot.done.outcome.hot, true);
  assert.equal(state().current, hot.done.outcome.to);
  assert.equal(starts(), startsBefore, 'Host 没有重启');
  const { extensions } = await client.call('extensions.list');
  assert.equal(extensions.find((entry: { name: string }) => entry.name === 'titles').description, 'update-e2e 换上的标题扩展');
  assert.equal((await client.call('hello', { client: 'e2e' })).update.id, hot.id);
  console.log(`  已换上 ${hot.done.outcome.to}，没有重启`);

  step('改了内核的版本：切换并重启');
  useVariant('kernel', [['src/app.ts', 'export const PROTOCOL_VERSION = 1;', 'export const PROTOCOL_VERSION = 1; // update-e2e']]);
  const started = Date.now();
  const { id } = await update(client);
  const down = Date.now();
  ({ client, hello } = await reconnect(id));
  const back = Date.now();
  assert.equal(hello.update.result, 'committed', JSON.stringify(hello.update));
  assert.equal(hello.update.hot, undefined);
  assert.equal(state().current, hello.update.to);
  assert.deepEqual(state().previous, [hot.done.outcome.to], '只留前一个版本');
  const second = hello.update.to as string;
  console.log(`  已提交 ${second}；暂存与切换共 ${back - started} 毫秒，其中连不上 ${back - down} 毫秒`);

  step('更新到一个加了表、在准备好之前出错的版本');
  const before = new DatabaseSync(join(data, 'host.sqlite'), { readOnly: true });
  const schema = Number((before.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  before.close();
  useVariant('broken', [
    ['src/store/database.ts', '\n];\n', ",\n  'CREATE TABLE update_e2e_trial (id INTEGER)'\n];\n"],
    ['src/app.ts', 'await launcher.prepared();', "throw new Error('update-e2e：这个版本在准备好之前出错');"]
  ]);
  const { id: broken } = await update(client);
  ({ client, hello } = await reconnect(broken));
  assert.equal(hello.update.result, 'rolled-back', JSON.stringify(hello.update));
  assert.match(hello.update.reason, /退出码 1/);
  assert.equal(state().current, second, '仍在上一个版本');
  assert.ok(lines.some(line => line.includes('launcher.database.backed-up')), '表结构变了，先备份');
  const after = new DatabaseSync(join(data, 'host.sqlite'), { readOnly: true });
  assert.equal(Number((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), schema, '数据库恢复成更新前的版本');
  assert.equal(after.prepare("SELECT name FROM sqlite_master WHERE name = 'update_e2e_trial'").get(), undefined);
  after.close();
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  console.log(`  已回滚：${hello.update.reason}；仍在 ${state().current}，表结构 ${schema}`);
  client.socket.close();
  step('启动器的记录');
  for (const line of lines.filter(entry => entry.startsWith('{') && entry.includes('"launcher.'))) {
    const { event, version, role, to, reason, how } = JSON.parse(line) as Record<string, string | undefined>;
    console.log(`  ${event} ${[version ?? to, role, how ?? reason].filter(Boolean).join(' · ')}`);
  }
  console.log('\n全部通过');
} catch (error) {
  console.error(lines.filter(line => /launcher\.|host\.(update|committed|stopping)|Error|错/.test(line)).slice(-40).join('\n'));
  throw error;
} finally {
  await stop();
}
