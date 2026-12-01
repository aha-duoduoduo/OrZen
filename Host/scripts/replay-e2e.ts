// End-to-end check of writing history into native sessions with the real Claude Code, Codex and Pi
// on this machine, in made-up conversations: switching between them and back, after a compaction on
// either side, going back past what was written, signed thinking, a picture, a long history, and a model's own compaction threshold. It runs on a free port with a temporary data
// directory and cheap models, deletes what it made, and costs a few cents. E2E_PI_MODEL picks Pi's.
//
//   node --disable-warning=ExperimentalWarning scripts/replay-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { sessionFile } from '../src/agents/claude/session-files.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { e2eConfig, ended, redSquare, runE2E, step, turn, upload } from './e2e-client.ts';

const MODELS: Record<string, string> = { 'claude-code': process.env.E2E_MODEL ?? 'haiku', codex: process.env.E2E_CODEX_MODEL ?? 'gpt-6.1-sol', pi: process.env.E2E_PI_MODEL ?? 'newapi/glm-5.3-flash' };
const EFFORTS: Record<string, string | null> = { 'claude-code': null, codex: 'low', pi: null };
const MODES: Record<string, string> = { 'claude-code': 'bypassPermissions', codex: 'full-access', pi: 'default' };
let drivers: Record<string, AgentDriver> = {};

await runE2E('replay', {
  start: ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    drivers = {
      'claude-code': new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
      codex: new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }),
      pi: new PiDriver({ executablePath: null, environment, log })
    };
    return startHost({ config: e2eConfig(root, project, token), log, agents: Object.values(drivers), extensions: [handoff()] });
  },
  steps: async e2e => {
    const { host, client, project, token, logs } = e2e;
    const conversations: string[] = [];
    const settingsOf = (agent: string) => ({ agent, model: MODELS[agent], effort: EFFORTS[agent], permissionMode: MODES[agent] });

    /// A turn in `agent`, switching to it first. What it answered and the turn's ID.
    const say = async (conversationId: string | null, agent: string, text: string, label: string) => {
      if (conversationId) await client.call('conversation.update', { id: conversationId, ...settingsOf(agent) });
      const sent = await turn(client, { text, ...(conversationId ? { conversationId } : { create: { ...settingsOf(agent), kind: 'project', cwd: project } }) }, { label, timeoutMs: 300_000 });
      if (!conversationId) conversations.push(sent.conversationId);
      console.log(`  ${label}：${sent.answer.replaceAll('\n', ' ').slice(0, 160)}`);
      return sent;
    };
    const handover = (turnId: string) =>
      host.store.turnItems(turnId, 'x.handoff.context')[0]?.data as { replayed?: number; items?: number; summary?: string | null; characters?: number } | undefined;
    const ranCommand = (turnId: string, word: string) => host.store.turnItems(turnId, 'command').some(item => String(item.data.command).includes(word));
    const said = (conversationId: string, text: string) => turn(client, { conversationId, text }, { label: text, timeoutMs: 300_000 });

    try {
      step('Codex 开始，切到 Claude Code：看到完整的调用，并接着用工具');
      const first = await say(null, 'codex', 'Remember the codeword BLUEBERRY. Run the shell command `echo CHERRY` and remember what it printed. Then reply ok.', 'Codex 第一轮');
      const id = first.conversationId;
      assert.ok(ranCommand(first.turnId, 'CHERRY'));
      const toClaude = await say(id, 'claude-code', 'What are the codeword and what that command printed? Then run `echo HELLO` with Bash and tell me all three.', 'Claude 接手');
      assert.match(toClaude.answer, /BLUEBERRY/);
      assert.match(toClaude.answer, /CHERRY/);
      assert.ok(ranCommand(toClaude.turnId, 'HELLO'), 'Claude 接手后要真的运行命令');
      const toClaudeNote = handover(toClaude.turnId);
      assert.ok(toClaudeNote?.replayed, '要写进会话而不是文字交接');

      step('切到 Pi，再切回 Codex：Codex 只补缺少的部分，答案不能从问题里抄');
      const toPi = await say(id, 'pi', 'Second codeword: ORANGE. What is the first codeword? Then run `echo $((1234*2))` with bash and tell me what it printed.', 'Pi 接手');
      assert.match(toPi.answer, /BLUEBERRY/);
      assert.match(toPi.answer, /2468/);
      assert.ok(ranCommand(toPi.turnId, '1234'));
      const back = await say(id, 'codex', 'List every codeword so far, and the number the multiplication command printed. Then run `echo TWO` and tell me that too.', 'Codex 切回');
      assert.match(back.answer, /BLUEBERRY/);
      assert.match(back.answer, /ORANGE/);
      assert.match(back.answer, /2468/);
      assert.ok(ranCommand(back.turnId, 'TWO'), '切回后要真的运行命令');
      const backNote = handover(back.turnId);
      assert.ok(backNote?.replayed);
      assert.ok(backNote!.items! < host.store.recentItems(id, 500).filter(item => item.kind === 'assistant' || item.kind === 'user' || item.kind === 'command').length, '只补缺少的部分');
      const again = await say(id, 'codex', 'Third codeword: MANGO. Run `echo $((111*3))`. Reply ok.', 'Codex 接着做');
      assert.equal(handover(again.turnId), undefined, '没有切换就没有交接');

      step('切回 Claude Code：读到离开期间的内容，自己的会话还在');
      const claudeBack = await say(id, 'claude-code', 'List every codeword so far, and the number the last command printed. Then run `echo THREE` with Bash and tell me.', 'Claude 切回');
      assert.match(claudeBack.answer, /MANGO/);
      assert.match(claudeBack.answer, /ORANGE/);
      assert.match(claudeBack.answer, /333/);
      assert.ok(ranCommand(claudeBack.turnId, 'THREE'));

      step('Claude Code 压缩后，放不下时切回 Codex：用它的摘要');
      await say(id, 'claude-code', 'Decision: we chose SQLITE because deployment is simple. Reply ok.', 'Claude 记下决定');
      await said(id, '/compact');
      await say(id, 'claude-code', 'Fourth fact: the port is 8123. Reply ok.', 'Claude 压缩后一轮');
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: 30 } });
      const fromSummary = await say(id, 'codex', 'Which database did we choose and why? What is the port? Then run `echo FOUR` and tell me.', 'Codex 读摘要');
      assert.match(fromSummary.answer, /sqlite/i);
      assert.match(fromSummary.answer, /8123/);
      assert.ok(ranCommand(fromSummary.turnId, 'FOUR'));
      assert.equal(handover(fromSummary.turnId)?.summary, 'claude-code');
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: null } });

      step('压缩过的 Claude Code 再切回来：接在压缩之后');
      await say(id, 'codex', 'Fifth codeword: PLUM. Reply ok.', 'Codex 记下');
      const afterCompaction = await say(id, 'claude-code', 'What is the newest codeword, which database did we choose, and what is the port? Then run `echo FIVE` with Bash and tell me.', 'Claude 压缩后切回');
      assert.match(afterCompaction.answer, /PLUM/);
      assert.match(afterCompaction.answer, /sqlite/i);
      assert.match(afterCompaction.answer, /8123/);
      assert.ok(ranCommand(afterCompaction.turnId, 'FIVE'));

      step('Codex 压缩后，放不下时切到 Pi：加密摘要转成文字');
      await say(id, 'codex', 'Decision: the cache is REDIS because it is already deployed. Reply ok.', 'Codex 记下决定');
      await said(id, '/compact');
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: 30 } });
      const sealed = await say(id, 'pi', 'Which cache did we choose and why? Reply in one sentence.', 'Pi 读转换后的摘要');
      assert.match(sealed.answer, /redis/i);
      assert.equal(handover(sealed.turnId)?.summary, 'codex');
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: null } });

      for (const [agent, other] of [['pi', 'claude-code'], ['codex', 'claude-code'], ['claude-code', 'codex']] as const) {
        step(`${agent} 回退到切换之前：已回退的内容不再带回来`);
        const start = await say(null, agent, 'Remember the codeword KEPT. Reply ok.', `${agent} 第一轮`);
        const dropped = await say(start.conversationId, other, 'Remember the codeword DROPPED. Reply ok.', `${other} 这一轮`);
        const later = await say(start.conversationId, agent, 'Which codewords do you know? Reply with them only.', `${agent} 切回`);
        assert.match(later.answer, /DROPPED/);
        await client.call('conversation.rewind', { id: start.conversationId, turnId: dropped.turnId });
        const rewound = await say(start.conversationId, agent, 'List every codeword mentioned so far in this conversation. Reply with them only.', `${agent} 回退后`);
        assert.match(rewound.answer, /KEPT/);
        assert.doesNotMatch(rewound.answer, /DROPPED/);
      }

      step('带签名思考的 Claude Code 切走再切回');
      MODELS['claude-code'] = process.env.E2E_THINKING_MODEL ?? 'sonnet';
      EFFORTS['claude-code'] = 'high';
      const thinking = await say(null, 'claude-code', 'Think it through: how many primes are below 50? Remember that number, and the codeword LYCHEE. Reply with the number.', 'Claude 思考');
      await say(thinking.conversationId, 'pi', 'Codeword from me: PEACH. Run `echo $((77*3))` with bash. Reply ok.', 'Pi 中途');
      const signed = await say(thinking.conversationId, 'claude-code', 'List every codeword and the number that last command printed. Then run `echo SIX` with Bash and tell me.', 'Claude 带思考切回');
      assert.match(signed.answer, /LYCHEE/);
      assert.match(signed.answer, /PEACH/);
      assert.match(signed.answer, /231/);
      assert.ok(ranCommand(signed.turnId, 'SIX'));
      const claudeThread = host.store.thread(host.store.turn(thinking.turnId)!.threadId!);
      const record = await sessionFile(join(homedir(), '.claude'), claudeThread!.nativeId!);
      const blocks = readFileSync(record!, 'utf8').split('\n').filter(line => line.includes('"type":"thinking"')).length;
      console.log(`  记录里带思考的条目：${blocks}`);
      MODELS['claude-code'] = process.env.E2E_MODEL ?? 'haiku';
      EFFORTS['claude-code'] = null;

      step('图片随交接带过去');
      const picture = await upload(host.port, 'color.png', 'image/png', redSquare(), { token });
      const pictured = await client.call('message.send', { requestId: randomUUID(), attachmentIds: [picture.id], text: 'Here is a picture. Reply ok.', create: { ...settingsOf('claude-code'), kind: 'project', cwd: project } });
      conversations.push(pictured.conversationId);
      await client.call('conversation.watch', { id: pictured.conversationId });
      await ended(client, pictured.turnId, 'Claude 看图', { timeoutMs: 200_000 });
      const color = await say(pictured.conversationId, 'codex', 'What color is the picture I sent earlier? Reply with one word.', 'Codex 看图');
      assert.match(color.answer, /red|红/i);
      assert.equal(handover(color.turnId)?.replayed, 2);

      step('长历史：约 7 万 Token 写进另外两个 Harness');
      // A message has a limit of its own, so the list comes in parts: words of about 8 letters, 7 parts.
      const part = (start: number) => Array.from({ length: 4_000 }, (_, index) => `item${start + index}`).join(' ');
      const long = await say(null, 'pi', `Reference list, keep it: ${part(0)}\nReply ok.`, 'Pi 长消息');
      for (let index = 1; index < 7; index += 1) await said(long.conversationId, `More of the list: ${part(index * 4_000)}\n${index === 3 ? 'The marker of this project is QUINCE-77. ' : ''}Reply ok.`);
      const longCodex = await say(long.conversationId, 'codex', 'What is the marker? Then run `echo LONG` and tell me.', 'Codex 读长历史');
      assert.match(longCodex.answer, /QUINCE-77/);
      assert.ok(ranCommand(longCodex.turnId, 'LONG'));
      const longClaude = await say(long.conversationId, 'claude-code', 'What is the marker? Then run `echo LONG2` with Bash and tell me.', 'Claude 读长历史');
      assert.match(longClaude.answer, /QUINCE-77/);
      assert.ok(ranCommand(longClaude.turnId, 'LONG2'));

      step('每个模型的上限来自 Harness 自己的设置；Pi 按模型设低阈值后写得少');
      for (const [agent, model] of [['claude-code', MODELS['claude-code']], ['codex', MODELS.codex], ['pi', MODELS.pi]] as const) {
        const limit = await drivers[agent]!.contextLimit!(model!, project);
        console.log(`  ${agent} ${model}：上下文 ${limit?.window}，压缩阈值 ${limit?.compactAt}`);
        assert.ok(limit && limit.window > 0 && limit.compactAt && limit.compactAt <= limit.window);
      }
      const piWindow = (await drivers.pi!.contextLimit!(MODELS.pi!, project))!.window;
      mkdirSync(join(project, '.pi'), { recursive: true });
      writeFileSync(join(project, '.pi', 'settings.json'), JSON.stringify({ compaction: { modelOverrides: { [MODELS.pi!]: { reserveTokens: piWindow - 20_000 } } } }));
      assert.equal((await drivers.pi!.contextLimit!(MODELS.pi!, project))!.compactAt, 20_000);
      const chunk = (start: number) => Array.from({ length: 1_500 }, (_, index) => `item${start + index}`).join(' ');
      const low = await say(null, 'claude-code', `Keep this list: ${chunk(0)}\nReply ok.`, 'Claude 长消息一');
      await said(low.conversationId, `More: ${chunk(2_000)}\nReply ok.`);
      await said(low.conversationId, `More: ${chunk(4_000)}\nReply ok.`);
      await said(low.conversationId, `More: ${chunk(6_000)}\nThe newest codeword is FIG. Reply ok.`);
      const lowPi = await say(low.conversationId, 'pi', 'What is the newest codeword? Then run `echo LOW` with bash and tell me.', 'Pi 低阈值接手');
      assert.match(lowPi.answer, /FIG/);
      assert.ok(ranCommand(lowPi.turnId, 'LOW'));
      const lowNote = handover(lowPi.turnId);
      console.log(`  共 ${lowNote?.items} 条，原样写入 ${lowNote?.replayed} 条`);
      assert.ok(lowNote!.replayed! < lowNote!.items!, '低阈值时只写最新的部分');
      rmSync(join(project, '.pi'), { recursive: true, force: true });

      const failed = logs.filter(line => /history\.failed|summary\.failed/.test(line));
      assert.deepEqual(failed, []);
    } finally {
      for (const id of conversations) await client.call('conversation.delete', { id }).catch(() => undefined);
    }
  }
});
