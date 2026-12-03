import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { media } from '../src/extensions/media/index.ts';
import { prompts } from '../src/extensions/prompts/index.ts';
import { alignRules, repeats, withItems } from '../src/extensions/prompts/rules.ts';
import { packageVersion } from '../src/server/version.ts';
import { enrollMachines, FakeDriver, machineConfig, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
const running = new Set<Host>();
const user = { kind: 'user' as const };

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  for (const host of running) await host.close();
  running.clear();
  directory.remove();
});

/// An agent whose global rules file is `file`.
const agent = (id: string, file: string) => Object.assign(new FakeDriver(id), { rulesFile: async () => file });
const call = (host: Host, method: string, params: Record<string, unknown> = {}) =>
  host.extensions.methods.get(`prompts.${method}`)!(params, { connectionId: null, user }) as any;

test("the user's text and a model's template come after what OrZen adds, and only to that agent and model", async () => {
  const claude = agent('claude-code', join(directory.path, 'claude', 'CLAUDE.md'));
  const codex = agent('codex', join(directory.path, 'codex', 'AGENTS.md'));
  const host = await testHost(join(directory.path, 'data'), [claude, codex], [prompts(), media()]);
  running.add(host);
  await call(host, 'setHarness', { agent: 'claude-code', content: '回答前先读相关文件。' });
  await call(host, 'saveTemplate', { agent: 'claude-code', name: '简短', mode: 'append', content: '回答简短。', models: ['opus'] });
  await assert.rejects(call(host, 'saveTemplate', { agent: 'claude-code', name: '换掉', mode: 'replace', content: 'x', models: [] }), /只有 Pi/);
  const both = await Promise.allSettled(['一', '二'].map(content => call(host, 'saveTemplate', { agent: 'claude-code', name: '同名', mode: 'append', content, models: [] })));
  assert.deepEqual(both.map(entry => entry.status).sort(), ['fulfilled', 'rejected'], '同时新建两个同名模板只成一个');

  await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude-code', kind: 'chat', model: 'opus' }, text: '你好' });
  const opened = claude.latest.options.instructions!;
  // OrZen's (here the media extension's) first, though it loads after; then the user's, then the model's.
  assert.ok(opened.indexOf('Markdown image') < opened.indexOf('回答前先读相关文件。'));
  assert.ok(opened.endsWith('回答前先读相关文件。\n\n回答简短。'));

  await host.service.send({ requestId: 'b', from: user, create: { agent: 'claude-code', kind: 'chat', model: 'sonnet' }, text: '你好' });
  assert.ok(!claude.latest.options.instructions!.includes('回答简短。'));
  await host.service.send({ requestId: 'c', from: user, create: { agent: 'codex', kind: 'chat' }, text: '你好' });
  assert.ok(!codex.latest.options.instructions!.includes('回答前先读相关文件。'));
});

test('rules are written to the agent\'s file, and a view of what a model gets marks what is said twice', async () => {
  const file = join(directory.path, 'claude', 'CLAUDE.md');
  const claude = agent('claude-code', file);
  const host = await testHost(join(directory.path, 'data'), [claude], [prompts(), media()]);
  running.add(host);
  assert.equal(existsSync(file), false);
  await call(host, 'setRules', { agent: 'claude-code', content: '# 沟通\n- 默认简体中文，按工程事实汇报。' });
  assert.equal(readFileSync(file, 'utf8'), '# 沟通\n- 默认简体中文，按工程事实汇报。\n');
  await call(host, 'setHarness', { agent: 'claude-code', content: '默认简体中文，按工程事实汇报' });
  await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude-code', kind: 'project', cwd: directory.path }, text: '你好' });

  const view = await call(host, 'compose', { agent: 'claude-code', model: 'opus' });
  assert.deepEqual(view.blocks.map((block: { layer: string }) => block.layer), ['builtin', 'rules', 'orzen', 'harness']);
  assert.equal(view.blocks[2].title, 'media');
  assert.deepEqual(view.repeats.map((pair: { a: { part: string }; b: { part: string } }) => [pair.a.part, pair.b.part]), [['rules', 'harness']]);

  // Changed on this machine by hand, a session opening leaves it and the file says so (合 1); released, it is left alone.
  writeFileSync(file, '自己改的\n');
  await host.service.send({ requestId: 'b', from: user, create: { agent: 'claude-code', kind: 'chat' }, text: '你好' });
  assert.equal(readFileSync(file, 'utf8'), '自己改的\n');
  assert.equal((await call(host, 'get')).files.find((entry: { agent: string }) => entry.agent === 'claude-code').kept, false);
  await call(host, 'releaseRules', { agent: 'claude-code' });
  assert.equal(readFileSync(file, 'utf8'), '自己改的\n');
});

test('two rules files line up item by item, and items copy into the section they came from', () => {
  const claude = '# 沟通与交付\n- 默认简体中文，按工程事实汇报：结论、证据、必要的限制。\n- 不使用互联网黑话。\n\n## 输出前检查\n- 输出前检查是否使用了简体中文\n';
  const codex = '# 沟通与交付\n- 默认中文，按工程事实汇报：结论、证据、必要的限制。\n- 不使用互联网黑话。\n- 需要澄清时优先用结构化提问工具。\n';
  assert.deepEqual(alignRules(claude, codex).map(item => [item.status, item.section]), [
    ['changed', '沟通与交付'], ['same', '沟通与交付'], ['left', '输出前检查'], ['right', '沟通与交付']
  ]);
  const copied = withItems(codex, [
    { section: '输出前检查', line: '- 输出前检查是否使用了简体中文' },
    { section: '沟通与交付', line: '- 不使用互联网黑话。' }
  ]);
  assert.equal(copied, `${codex.trimEnd()}\n\n## 输出前检查\n- 输出前检查是否使用了简体中文\n`);
  assert.equal(withItems(copied, [{ section: '沟通与交付', line: '- 新的一条' }]).split('\n')[4], '- 新的一条');
  assert.deepEqual(repeats([{ id: 'a', text: '- 说中文。' }, { id: 'b', text: '说中文' }]).length, 1);
  // A rule's first half said again is said twice; a few words in common are not.
  assert.equal(repeats([{ id: 'a', text: '- 默认简体中文，按工程事实汇报：结论、证据、必要的限制。简洁连贯。' }, { id: 'b', text: '默认简体中文，按工程事实汇报：结论、证据' }]).length, 1);
  assert.equal(repeats([{ id: 'a', text: '- 默认简体中文，按工程事实汇报。' }, { id: 'b', text: '- 简体中文' }]).length, 0);
});

test('a change on one machine reaches the others, each writing its own agents\' files; the later change is kept', async () => {
  const one = await machine('A');
  const two = await machine('B');
  enrollMachines([one.host, two.host]);
  await waitFor(() => one.host.machines.find(two.host.info.id)?.online && two.host.machines.find(one.host.info.id)?.online, 10_000);

  await call(one.host, 'setRules', { agent: 'codex', content: '- 默认中文\n' });
  await waitFor(() => existsSync(two.file) && readFileSync(two.file, 'utf8') === '- 默认中文\n', 5_000);
  await call(two.host, 'setHarness', { agent: 'codex', content: '先测试再提交' });
  await waitFor(async () => (await call(one.host, 'get')).layers.harness.codex === '先测试再提交', 5_000);
  assert.equal(readFileSync(one.file, 'utf8'), '- 默认中文\n');
  const seen = await call(one.host, 'machines');
  assert.deepEqual(seen.machines.map((entry: { name: string; files: { agent: string; kept: boolean }[] }) => [entry.name, entry.files[0]!.kept]), [['A', true], ['B', true]]);
});

async function machine(name: string): Promise<{ host: Host; file: string }> {
  const file = join(directory.path, name, 'codex', 'AGENTS.md');
  const host = await startHost({
    config: await machineConfig(join(directory.path, name, 'data'), name), agents: [agent('codex', file)], extensions: [prompts()],
    log: () => undefined, version: packageVersion()
  });
  running.add(host);
  return { host, file };
}
