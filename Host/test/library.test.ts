import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { library } from '../src/extensions/library/index.ts';
import { searchExcerpt } from '../src/extensions/library/excerpt.ts';
import * as transitions from '../src/core/transitions/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver], [library()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const chat = (text: string) => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text });

test('agents find earlier conversations by their titles and messages', async () => {
  const deploy = await chat('部署到群晖');
  driver.latest.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '已经把镜像推到 NAS，端口 8443。' } });
  driver.latest.end();
  const other = await chat('写周报');
  const search = async (query: string) => JSON.parse((await callTool(driver.latest, 'search_conversations', { query })).text);
  assert.deepEqual((await search('周报')).map((hit: { conversationId: string }) => hit.conversationId), [other.conversationId]);
  const [byMessage] = await search('8443');
  assert.equal(byMessage.conversationId, deploy.conversationId);
  assert.match(byMessage.snippet, /端口 8443/);
  assert.deepEqual(await search('100%'), []);
});

test('message search pages preserve exact locations, filter projects, and match text rather than JSON metadata', async () => {
  const project = host.store.write(tx => transitions.createConversation(tx, {
    title: '部署项目', kind: 'project', cwd: directory.path, agent: 'fake', model: null, effort: null,
    permissionMode: null, parentId: null, origin: { kind: 'user' }
  }));
  const ordinary = await chat('普通聊天');
  driver.latest.end();
  const append = (conversationId: string, text: string, metadata = '') => host.store.write(tx => transitions.appendItem(tx, {
    conversationId, turnId: null, kind: 'assistant', status: 'completed', data: { text, metadata }
  }));
  const projectItems = Array.from({ length: 17 }, (_, index) => append(project.id, `步骤 ${index}：日志输出\n正文定位 100%_ 完成。`));
  append(ordinary.conversationId, '正文定位，在另一个项目之外');
  append(project.id, '这段正文没有那个词', '仅元数据');
  const hidden = append(project.id, '正文定位：已删除的消息');
  host.store.write(tx => tx.putItem({ ...hidden, deleted: true }));
  const client = await connect(host.port);
  try {
    const first = await client.call('library.searchPage', { query: '正文定位', cwd: directory.path, limit: 8 });
    assert.equal(first.hits.length, 8);
    assert.equal(typeof first.cursor, 'number', '还有更早的行');
    const second = await client.call('library.searchPage', { query: '正文定位', cwd: directory.path, limit: 8, cursor: first.cursor });
    const third = await client.call('library.searchPage', { query: '正文定位', cwd: directory.path, limit: 8, cursor: second.cursor });
    const all = [...first.hits, ...second.hits, ...third.hits];
    assert.equal(all.length, 17);
    assert.equal(new Set(all.map(hit => hit.itemId)).size, 17, '翻页不重复、不遗漏');
    assert.equal(third.cursor, null, '读到了最早的一行');
    assert.deepEqual(all.map(hit => hit.itemId), [...projectItems].reverse().map(item => item.id), '从新到旧');
    assert.deepEqual(new Set(all.map(hit => hit.itemId)), new Set(projectItems.map(item => item.id)));
    for (const hit of all) {
      assert.equal(hit.conversation.id, project.id);
      const original = host.store.item(hit.itemId)!;
      assert.equal(hit.position, original.position);
      assert.equal(hit.turnId, original.turnId);
      assert.match(hit.snippet, /正文定位 100%_/);
    }
    assert.equal((await client.call('library.searchPage', { query: '正文定位', limit: 30 })).hits.length, 18);
    assert.equal((await client.call('library.searchPage', { query: '100%_', limit: 30 })).hits.length, 17);
    assert.equal((await client.call('library.searchPage', { query: '输出\n正文定位', limit: 30 })).hits.length, 17);
    assert.deepEqual((await client.call('library.searchPage', { query: '仅元数据' })).hits, []);
    assert.deepEqual((await client.call('library.searchPage', { query: '', limit: 8 })).hits, []);
    host.store.write(tx => tx.putConversation({ ...project, deletedAt: new Date().toISOString() }));
    assert.equal((await client.call('library.searchPage', { query: '正文定位', limit: 30 })).hits.length, 1);
  } finally {
    client.socket.close();
  }
});

test('an excerpt of a line full of unclosed links takes no longer than its length', () => {
  const line = '[x]('.repeat(40_000) + ' 结尾';
  const started = performance.now();
  assert.match(searchExcerpt(line, '结尾'), /结尾$/);
  // Scanning on from every unclosed link took about 7 seconds here.
  assert.ok(performance.now() - started < 2_000);
});

test('search excerpts show readable prose and literal code, retaining evidence for source-only matches', async () => {
  const sent = await chat('验证搜索摘要');
  const markdown = [
    '# 界面验证', '', '**玉兰花**在雨后开放。',
    '[打开本地预览](file:///tmp/preview(1).html) 与 [查看网页](https://example.com/page)',
    '参考 [接口文档][guide] 和 `file_name`。',
    '修改了 [`store.ts`](Host/src/store/store.ts) 里的查询，[a \\* b](x) 也在。',
    '[guide]: https://example.com/reference', '',
    '```ts', 'const code_token = "[保留代码](https://example.com/code)";', '```'
  ].join('\n');
  driver.latest.emit({ type: 'item', nativeId: 'snippet', kind: 'assistant', status: 'completed', data: { text: markdown } });
  driver.latest.end();
  const client = await connect(host.port);
  try {
    const find = async (query: string) => {
      const page = await client.call('library.searchPage', { query });
      assert.equal(page.hits.length, 1);
      assert.equal(page.hits[0].conversation.id, sent.conversationId);
      return page.hits[0].snippet as string;
    };
    const prose = await find('玉兰花');
    assert.ok(prose.startsWith('界面验证 玉兰花在雨后开放。'));
    assert.match(prose, /打开本地预览 与 查看网页/);
    assert.match(prose, /参考 接口文档 和 file_name/);
    assert.doesNotMatch(prose, /file:\/\/|preview\(1\)|\*\*|\[guide\]|# 界面/);
    // A link's text keeps its code and escaped characters.
    assert.match(await find('里的查询'), /修改了 store\.ts 里的查询，a \* b 也在。/);
    const code = await find('code_token');
    assert.match(code, /const code_token = "\[保留代码\]\(https:\/\/example.com\/code\)";/);
    assert.doesNotMatch(code, /```ts/);
    const url = await find('file:///tmp/preview(1).html');
    assert.doesNotMatch(url, /^原文匹配：/);
    assert.match(url, /file:\/\/\/tmp\/preview\(1\).html/);
    const syntax = await find('**玉兰花**');
    assert.doesNotMatch(syntax, /^原文匹配：/);
    assert.match(syntax, /\*\*玉兰花\*\*/);
  } finally {
    client.socket.close();
  }
});
