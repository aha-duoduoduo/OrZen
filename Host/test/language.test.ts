import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENGLISH, ENGLISH_PATTERNS } from '../src/contracts/english.ts';
import { languageOf, localize, translate } from '../src/contracts/language.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

const HAN = /[一-鿿]/;

test('every entry of the English table is English, and every pattern takes its own Chinese', () => {
  for (const [chinese, english] of Object.entries(ENGLISH)) assert.ok(!HAN.test(english), `${chinese} → ${english}`);
  for (const [chinese, english] of ENGLISH_PATTERNS) {
    assert.ok(!HAN.test(english), english);
    const sample = chinese.replaceAll('{?}', '').replaceAll('{}', '已停止');
    const said = translate(sample);
    assert.ok(said !== null && !HAN.test(said), `${JSON.stringify(sample)} → ${said}`);
  }
});

test('the app says its language; one that says nothing, or another one, gets Chinese', () => {
  assert.equal(languageOf('en'), 'en');
  assert.equal(languageOf('en-GB'), 'en');
  assert.equal(languageOf('zh-Hans'), 'zh');
  assert.equal(languageOf(undefined), 'zh');
  assert.equal(languageOf('english'), 'zh');
});

test('the Host’s words go out in English, the user’s and the agent’s as they are', () => {
  const message = {
    type: 'changes',
    conversations: [{ id: 'c', title: '停止', titleSource: 'user', preview: '已停止' }],
    turns: [{ id: 't', failure: { class: 'transport', message: 'Claude Code 已退出' } }],
    items: [
      { id: 'u', conversationId: 'c', kind: 'user', data: { text: '停止' } },
      { id: 'a', conversationId: 'c', kind: 'assistant', data: { text: '把这个文件改一下' } },
      { id: 'n', conversationId: 'c', kind: 'notice', data: { text: '已停止', level: 'info' } },
      { id: 'x', conversationId: 'c', kind: 'x.checkpoints.turn', data: { display: { title: '改动了 3 个文件', text: 'a.ts、b.ts、c.ts 等', actions: [{ label: '查看改动' }] } } },
      { id: 'h', conversationId: 'c', kind: 'x.handoff.replay', data: { display: { title: '交接给 codex', text: '写入 12 条记录，较早的内容用了压缩摘要，2 个附件' } } },
      { id: 'd', conversationId: 'c', kind: 'x.delegate.task', data: { display: { title: '子代理：看看日志', text: '把这个文件改一下' } } }
    ]
  };
  const english = localize(message, 'en') as any;
  assert.deepEqual(english.conversations, message.conversations);
  assert.equal(english.turns[0]!.failure.message, 'Claude Code quit');
  assert.deepEqual(english.items.slice(0, 2), message.items.slice(0, 2));
  assert.equal(english.items[2]!.data.text, 'Stopped');
  assert.deepEqual(english.items[3]!.data.display, { title: 'Changed 3 files', text: 'a.ts, b.ts, c.ts and more', actions: [{ label: 'View Changes' }] });
  assert.equal(english.items[4]!.data.display.text, 'wrote 12 records, older content as a compaction summary, 2 attachments');
  assert.deepEqual(english.items[5]!.data.display, { title: 'Subagent: 看看日志', text: '把这个文件改一下' });
  assert.equal(localize(message, 'zh'), message);
  const delta = { type: 'delta', conversationId: 'c', text: '停止' };
  assert.equal(localize(delta, 'en'), delta);
});

test('lists, nested parts and a sign-in question', () => {
  assert.equal(translate('5 小时、每周重置'), '5 Hours, Weekly reset');
  assert.equal(translate('把模型从 默认（Opus） 改成 Fable，思考强度从高改成中'), 'changed model from Default (Opus) to Fable, reasoning from High to Medium');
  assert.equal(translate('把这个文件改一下'), null);
  assert.equal(translate('25 万'), '250K');
  assert.equal(translate('下载新版本（3.2 MB，第 2 次）'), 'Downloading the new version (3.2 MB, attempt 2)');
  assert.deepEqual([translate('改动了 1 个文件'), translate('改动了 2 个文件'), translate('OrZen 协调')], ['Changed 1 file', 'Changed 2 files', 'OrZen Coordinator']);
  const question = '授权码不完整，请复制页面上的整段。\n\n重新登录 Claude Code，任选一种：\n\n在这台 Mac 上：[打开登录页](http://a)，在浏览器里点同意，会自动完成。\n\n在手机或其他设备上：[打开登录页](https://b)，同意后复制页面上的授权码，贴回这里。';
  assert.equal(translate(question), 'The code is incomplete. Copy all of it from the page.\n\nSign in to Claude Code again in one of these ways:\n\nOn this Mac: [open the sign-in page](http://a) and agree in the browser; it finishes by itself.\n\nOn a phone or another device: [open the sign-in page](https://b), agree, then copy the code on the page and paste it here.');
});

test('each connection gets the Host’s words in its own language', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new FakeDriver()]);
  try {
    const [english, chinese, older] = await Promise.all([connect(host.port), connect(host.port), connect(host.port)]);
    await english.call('hello', { client: 'test', language: 'en' });
    await chinese.call('hello', { client: 'test', language: 'zh-Hans' });
    await older.call('hello', { client: 'test' });
    const failed = (client: typeof english) => client.call('conversation.watch', { id: 'none' }).then(() => '', (error: Error) => error.message);
    assert.equal(await failed(english), 'The conversation doesn’t exist');
    assert.equal(await failed(chinese), '对话不存在');
    assert.equal(await failed(older), '对话不存在');
    for (const client of [english, chinese, older]) client.socket.close();
    // A device taking up an invitation is answered over HTTP, in the language it asks in.
    const redeem = (language?: string) => fetch(`http://127.0.0.1:${host.port}/v2/invite`, { method: 'POST', body: '{"id":"none"}', headers: language ? { 'accept-language': language } : {} })
      .then(async response => ((await response.json()) as { error: { message: string } }).error.message);
    assert.deepEqual([await redeem('en'), await redeem()], ['This invitation doesn’t exist, was already used, or has expired', '邀请不存在、已经用过或已过期']);
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a question’s choices keep their words: the answer is read back by them', () => {
  const item = { id: 'q', conversationId: 'c', kind: 'request', data: { request: 'question', questions: [
    { id: 'code', header: '登录', question: '选一个', options: [{ label: '取消', description: '已在浏览器中完成' }] }
  ] } };
  const english = localize(item, 'en') as any;
  assert.deepEqual(english.data.questions[0], { id: 'code', header: 'Sign In', question: 'Choose one', options: [{ label: '取消', description: 'Done in the browser' }] });
});

test('every built-in extension’s description and settings, and compaction options, have English', async () => {
  const { discover } = await import('../src/core/loader.ts');
  const { compactionOptions } = await import('../src/agents/compaction.ts');
  const found = await discover(new URL('../src/extensions', import.meta.url).pathname, 'built-in');
  for (const { extension } of found) {
    const texts = [extension.description ?? '', ...(extension.settings ?? []).flatMap(setting => [setting.label, setting.description ?? '', ...(setting.choices ?? []).map(choice => choice.label)])];
    for (const text of texts.filter(text => HAN.test(text))) {
      const english = translate(text);
      assert.ok(english !== null && !HAN.test(english), `${extension.name}: ${text}`);
    }
  }
  for (const option of compactionOptions()) {
    for (const text of [option.label, option.description ?? '', ...(option.choices ?? []).map(choice => choice.label)].filter(text => HAN.test(text))) {
      const english = translate(text);
      assert.ok(english !== null && !HAN.test(english), `compaction.${option.key}: ${text}`);
    }
  }
});

test('a count before two words is singular for one, and an imported conversation’s own title is translated', () => {
  assert.deepEqual([translate('1 个后台命令没有新输出，已请 Agent 查看'), translate('2 个后台命令没有新输出，已请 Agent 查看')],
    ['1 background command went quiet; asked the agent to check them', '2 background commands went quiet; asked the agent to check them']);
  assert.deepEqual([translate('使用 T3 Code 的额度修复'), translate('OrZen 额度修复')], ['Use T3 Code’s Usage Fix', 'OrZen Usage Fix']);
  const conversations = [{ id: 'a', title: '导入的对话', titleSource: 'auto' }, { id: 'b', title: '停止', titleSource: 'auto' }];
  assert.deepEqual((localize({ type: 'changes', conversations }, 'en') as any).conversations.map((entry: { title: string }) => entry.title), ['Imported Conversation', '停止']);
});

test('a name in Chinese keeps a space only beside Latin letters and digits', async () => {
  const { spacedName } = await import('../src/contracts/language.ts');
  assert.deepEqual([spacedName('测试机 上的 Host 重启了'), spacedName('Studio 上的 Host 重启了')], ['测试机上的 Host 重启了', 'Studio 上的 Host 重启了']);
  assert.deepEqual([translate('测试机上的 Host 重启了'), translate('Studio 现在连不上')], ['The Host on 测试机 restarted', 'Can’t reach Studio right now']);
});
