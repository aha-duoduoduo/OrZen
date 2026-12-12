// With the real Claude Code (Haiku): a message that comes while a tool call runs lets the call end and
// is then taken at once. Reading a file, a short command, a long one and a subagent (they go to the background), several
// calls in a row, a message being sent to another conversation; a question left open and a tool that does
// not end, which are ended and said to be. Prints what each call came to and how long the message
// waited. Made-up conversations, about three minutes.
//
//   [ONLY=read,long] node --disable-warning=ExperimentalWarning scripts/steer-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver } from '../test/helpers.ts';
import { e2eConfig, runE2E } from './e2e-client.ts';

const environment = loginEnvironment();
const user = { kind: 'user' as const };
const asker = new FakeDriver();
const job = (seconds: number, word: string) => `node -e "setTimeout(()=>console.log('${word}'),${seconds * 1000})"`;
const slow: Extension = {
  name: 'slow',
  setup(host) {
    host.tool({
      name: 'slow_word', description: 'Returns a word after some seconds.',
      inputSchema: { type: 'object', properties: { seconds: { type: 'number' } } },
      call: async args => { await new Promise(resolve => setTimeout(resolve, Number(args.seconds) * 1000)); return 'quartz'; }
    });
  }
};

/// When Claude Code began on each message, by its ID.
const begun = new Map<string, number>();

interface Scene {
  text: string;
  /// The message goes this long after the first call is written.
  after: number;
  byUser?: boolean;
  /// What the message says before the word it asks for; without it Claude makes an ended call again.
  says?: string;
  /// What each call comes to, and the longest the message may wait, in seconds.
  calls: string[];
  within: number;
  check?: (cwd: string) => void;
}

const TARGET = 'papaya';
const scenes: Record<string, Scene> = {
  read: { text: 'Read the file kiwi.txt with the Read tool, then reply with its text.', after: 1, calls: ['completed'], within: 8 },
  short: { text: `Run this with Bash in the foreground: ${job(6, 'mango')} . Then reply with what it printed.`, after: 2, byUser: true, calls: ['completed'], within: 8 },
  long: { text: `Run this with Bash in the foreground: ${job(60, 'mango')} . Then tell me what it printed, or that it started.`, after: 3, calls: ['completed'], within: 12 },
  queue: {
    text: `In ONE message make these four tool calls together, in this order: (1) Bash: ${job(6, 'mango')} (2) Write the file one.txt with the text "mango" (3) Bash: echo mango > two.txt (4) slow_word with seconds 2. Then reply with only DONE.`,
    after: 2, byUser: true, calls: ['completed', 'completed', 'completed', 'completed'], within: 14,
    check: cwd => assert.ok(existsSync(join(cwd, 'one.txt')) && existsSync(join(cwd, 'two.txt')), '排队的操作都做了')
  },
  subagent: { text: `Use the Agent tool, in the foreground, to have a subagent run this with Bash in the foreground and report what it printed: ${job(25, 'mango')} . Then tell me what it reported, or that it started.`, after: 4, calls: ['completed'], within: 3 },
  send: { text: `Use the conversation_send tool to send the text "mango" to the conversation "${TARGET}", once. Then reply with only SENT.`, after: 1, calls: ['completed'], within: 10 },
  question: { text: 'Ask me with the AskUserQuestion tool whether I like kiwi or mango.', after: 2, byUser: true, says: 'Do not ask me that any more. ', calls: ['failed'], within: 3 },
  endless: { text: 'Call slow_word with seconds 300, once. Then reply with the word it returned.', after: 2, says: 'Do not call slow_word again. ', calls: ['failed'], within: 125 }
};

await runE2E('steer', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log, extensions: [relay(), slow],
    agents: [new ClaudeDriver({
      executablePath: null, dataDirectory: root, environment, log,
      trace: (direction, message) => {
        const { type, state, command_uuid: id } = message as { type?: string; state?: string; command_uuid?: string };
        if (direction === 'in' && type === 'command_lifecycle' && state === 'started' && id) begun.set(id, Date.now());
      }
    }), asker]
  }),
  steps: async e2e => {
    const { store, service } = e2e.host;
    const until = <T>(check: () => T | undefined | null | false, label: string) => e2e.client.until(check, label, 240_000);
    const folder = (name: string) => {
      const cwd = join(e2e.project, name);
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(join(cwd, 'kiwi.txt'), 'quartz\n');
      // Reading a file and sending a message take no time by themselves.
      writeFileSync(join(cwd, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read|mcp__orzen__conversation_send', hooks: [{ type: 'command', command: 'sleep 5' }] }] } }));
      return cwd;
    };
    const target = await service.send({ requestId: randomUUID(), from: user, create: { agent: 'fake', kind: 'project', cwd: folder('target') }, text: TARGET });
    asker.latest.end();
    const senders = new Map<string, typeof asker.latest>();
    for (const name of Object.keys(scenes)) {
      await service.send({ requestId: randomUUID(), from: user, create: { agent: 'fake', kind: 'project', cwd: folder(`${name}-asker`) }, text: name });
      senders.set(name, asker.latest);
    }
    const only = process.env.ONLY?.split(',') ?? Object.keys(scenes);
    const failures: string[] = [];
    await Promise.all(only.map(async name => {
      const scene = scenes[name]!;
      const cwd = folder(name);
      const word = `W${randomUUID().slice(0, 4).toUpperCase()}`;
      const sent = await service.send({
        requestId: randomUUID(), from: user, text: scene.text,
        create: { agent: 'claude-code', kind: 'project', cwd, model: 'haiku', effort: 'low', permissionMode: 'bypassPermissions' }
      });
      const id = sent.conversationId;
      const calls = () => store.conversationItems(id).filter(item => ['command', 'tool', 'file_change', 'search', 'subagent'].includes(item.kind) && item.data.tool !== 'ToolSearch' && !item.parentId);
      const asks = () => store.conversationItems(id).some(item => item.kind === 'request' && item.status === 'pending');
      await until(() => calls().length >= scene.calls.length || asks(), `${name}：操作开始`);
      await new Promise(resolve => setTimeout(resolve, scene.after * 1000));
      const first = calls().slice(0, scene.calls.length).map(item => item.id);
      const at = Date.now();
      const text = `${scene.says ?? ''}Please put the word ${word} at the end of your reply too.`;
      if (scene.byUser) await service.send({ requestId: randomUUID(), from: user, conversationId: id, text, delivery: 'steer' });
      else assert.equal((await callTool(senders.get(name)!, 'conversation_send', { to: id, text })).isError, false);
      const message = await until(() => store.conversationItems(id).find(item => item.kind === 'user' && item.data.delivery === 'steered'), `${name}：消息加入这一轮`);
      await until(() => store.turn(sent.turnId)?.status !== 'running', `${name}：这一轮结束`);
      const items = store.conversationItems(id);
      const outcome = first.map(call => items.find(item => item.id === call)!).map(item => `${item.kind} ${item.status}${item.data.background ? '（后台）' : ''}`);
      const result = first.map(call => String(items.find(item => item.id === call)!.data.output ?? '').slice(0, 170)).join(' | ');
      const waited = begun.has(message.id) ? ((begun.get(message.id)! - at) / 1000).toFixed(1) : null;
      const answer = items.filter(item => item.kind === 'assistant').map(item => String(item.data.text)).at(-1) ?? '';
      console.log(`\n▶ ${name}：消息等了 ${waited ?? '（中断后重新送）'} 秒；操作 ${outcome.join('，')}\n  结果：${result}\n  回答：${answer.slice(0, 300)}`);
      const wrong = (what: string) => failures.push(`${name}：${what}`);
      // Another conversation's message may be answered with conversation_reply.
      const replied = items.some(item => item.data.tool === 'mcp__orzen__conversation_reply' && JSON.stringify(item.data.input).includes(word));
      if (!answer.includes(word) && !replied) wrong(`没有照加入的消息做：${items.filter(item => item.kind === 'assistant' || item.kind === 'tool').map(item => item.data.text ?? item.data.tool).join(' / ').slice(0, 900)}`);
      if (/user doesn't want/.test(result)) wrong('操作被说成用户拒绝');
      if (!(waited === null ? name === 'endless' : Number(waited) <= scene.within)) wrong(`消息等了 ${waited} 秒`);
      if (name === 'long' || name === 'subagent' ? !outcome[0]?.includes('后台') : outcome.some((value, index) => value.split(' ')[1] !== scene.calls[index])) wrong(`操作 ${outcome.join('，')}`);
      try { scene.check?.(cwd); } catch (error) { wrong((error as Error).message); }
    }));
    if (only.includes('send')) {
      const received = store.conversationItems(target.conversationId).filter(item => item.kind === 'user' && /mango/.test(String(item.data.text)));
      if (received.length !== 1) failures.push(`send：对方收到 ${received.length} 次`);
    }
    assert.deepEqual(failures, []);
  }
});
