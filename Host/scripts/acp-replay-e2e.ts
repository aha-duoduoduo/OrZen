// End-to-end check of handing a conversation to DeepSeek Harness, OpenCode and Antigravity with
// the real programs on this machine: a made-up conversation of more than 48,000 characters goes to
// each, written into DeepSeek's and OpenCode's sessions and as text to Antigravity, then each takes
// it back with only what it missed. Claude Code starts it. DeepSeek and OpenCode keep their
// sessions in temporary folders (DeepSeek reads this machine's key and endpoint through links, so
// it is not read here); OpenCode uses a free model. Antigravity uses this machine's account.
// E2E_AGENTS names some of them, as `deepseek,antigravity`.
//
//   node --disable-warning=ExperimentalWarning scripts/acp-replay-e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { deepSeekAgent } from '../src/agents/acp/deepseek.ts';
import { openCodeAgent } from '../src/agents/acp/opencode.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { hostVersion } from '../src/server/version.ts';
import { e2eConfig, runE2E, step, turn } from './e2e-client.ts';

const MODELS: Record<string, string | null> = {
  'claude-code': process.env.E2E_MODEL ?? 'haiku', deepseek: null, opencode: process.env.E2E_OPENCODE_MODEL ?? 'opencode/big-pickle', antigravity: null
};
const MODES: Record<string, string> = { 'claude-code': 'bypassPermissions', deepseek: 'bypassPermissions', opencode: 'bypassPermissions', antigravity: 'bypassPermissions' };

const scratch = mkdtempSync(join(tmpdir(), 'orzen-acp-replay-'));
const dshHome = join(scratch, 'dsh');
mkdirSync(join(dshHome, 'profiles'), { recursive: true });
for (const name of ['.env', 'cordis.patch.yml']) symlinkSync(join(homedir(), '.dsh', name), join(dshHome, name));
cpSync(join(homedir(), '.dsh', 'profiles', 'acp'), join(dshHome, 'profiles', 'acp'), { recursive: true });
const openCodeData = Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map(kind => [`XDG_${kind}_HOME`, join(scratch, 'opencode', kind.toLowerCase())]));
const base = loginEnvironment();
const deepSeekEnvironment = async () => ({ ...(await base()), DSH_HOME: dshHome });
const openCodeEnvironment = async () => ({ ...(await base()), ...openCodeData });
let drivers: Record<string, AgentDriver> = {};
const TAKERS = (process.env.E2E_AGENTS ?? 'deepseek,opencode,antigravity').split(',');
const CODEWORDS: Record<string, string> = { deepseek: 'TANGO', opencode: 'UMBRA', antigravity: 'VELVET' };

await runE2E('acp-replay', {
  start: async ({ root, project, token, log }) => {
    const options = { hostVersion: hostVersion(), dataDirectory: root, log };
    const config = async <T>(found: Promise<T | null>, name: string) => (await found) ?? assert.fail(`这台主机没有 ${name}`);
    drivers = {
      'claude-code': new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: base, log }),
      deepseek: new AcpDriver(await config(deepSeekAgent(deepSeekEnvironment), 'DeepSeek Harness'), { ...options, environment: deepSeekEnvironment }),
      opencode: new AcpDriver(await config(openCodeAgent(openCodeEnvironment), 'OpenCode'), { ...options, environment: openCodeEnvironment }),
      antigravity: new AcpDriver(await config(antigravityAgent(base, { dataDirectory: root, log }), 'agy'), { ...options, environment: base })
    };
    return startHost({ config: e2eConfig(root, project, token), log, agents: Object.values(drivers), extensions: [handoff()] });
  },
  steps: async e2e => {
    const { host, client, project, logs } = e2e;
    const conversations: string[] = [];
    const settingsOf = (agent: string) => ({ agent, model: MODELS[agent], permissionMode: MODES[agent] });
    const say = async (conversationId: string | null, agent: string, text: string, label: string) => {
      if (conversationId) await client.call('conversation.update', { id: conversationId, ...settingsOf(agent) });
      const sent = await turn(client, { text, ...(conversationId ? { conversationId } : { create: { ...settingsOf(agent), kind: 'project', cwd: project } }) }, { label, timeoutMs: 400_000 });
      if (!conversationId) conversations.push(sent.conversationId);
      console.log(`  ${label}：${sent.answer.replaceAll('\n', ' ').slice(0, 200)}`);
      return sent;
    };
    const handover = (turnId: string) => host.store.turnItems(turnId, 'x.handoff.context')[0]?.data as
      { replayed?: number; items?: number; omitted?: number; characters?: number } | undefined;
    const ran = (turnId: string, word: string) => host.store.turnItems(turnId, 'command').some(item => String(item.data.command).includes(word));
    const thread = (turnId: string) => host.store.thread(host.store.turn(turnId)!.threadId!)!;
    const fresh = async (turnId: string, agent: string) => {
      const current = host.store.turn(turnId)!;
      assert.equal(host.store.turnItems(turnId, 'compaction').length, 0, `${agent} 一接手就压缩了`);
      const limit = await drivers[agent]!.contextLimit!(MODELS[agent] ?? null, project);
      console.log(`    上下文 ${current.context?.usedTokens ?? '?'} / 窗口 ${limit?.window ?? '?'}`);
      if (current.context && limit) assert.ok(current.context.usedTokens < limit.window / 2, '接手后用掉的不到窗口的一半');
    };

    try {
      step('先让三家各跑一轮，Host 记下它们报的窗口大小');
      for (const agent of TAKERS) {
        await say(null, agent, 'Reply with the single word ok.', `${agent} 预热`);
        const limit = await drivers[agent]!.contextLimit!(MODELS[agent] ?? null, project);
        console.log(`    ${agent} 窗口 ${limit?.window}`);
        assert.ok(limit && limit.window >= 100_000, `${agent} 的窗口没读到`);
      }

      step('Claude Code 开头：一次命令，再加五条长消息，共六万多字');
      const first = await say(null, 'claude-code', 'Run `echo $((4321*3))` with Bash and remember what it printed. Reply ok.', 'Claude 第一轮');
      const id = first.conversationId;
      assert.ok(ran(first.turnId, '4321'));
      const words = (start: number) => Array.from({ length: 1_400 }, (_, index) => `w${start + index}`).join(' ');
      for (let index = 0; index < 5; index += 1) {
        const marker = index === 2 ? ' The marker of this project is QUINCE-77. ' : ' ';
        await say(id, 'claude-code', `Reference list ${index + 1}, keep it: ${words(index * 2_000)}${marker}${words(index * 2_000 + 1_400)}\nReply ok.`, `Claude 长消息 ${index + 1}`);
      }
      const total = host.store.recentItems(id, 500).filter(item => item.kind === 'user').reduce((sum, item) => sum + String(item.data.text).length, 0);
      console.log(`    用户消息共 ${total} 字`);
      assert.ok(total > 48_000);

      const answers: Record<string, string> = {};
      for (const agent of TAKERS) {
        const word = CODEWORDS[agent]!;
        const written = agent !== 'antigravity';
        step(`切到 ${agent}：${written ? '写进它的会话' : '文字交接'}，不省略，不压缩，接着用工具`);
        const echo = `SWITCHED-${agent.toUpperCase()}`;
        const taken = await say(id, agent, `What is the marker of this project, and what number did the earlier multiplication command print? Then run the shell command \`echo ${echo}\` and tell me exactly what it printed.`, `${agent} 接手`);
        assert.match(taken.answer, /QUINCE-77/);
        assert.match(taken.answer, /12963/);
        assert.ok(ran(taken.turnId, echo), `${agent} 接手后要真的运行命令`);
        const note = handover(taken.turnId);
        console.log(`    交接：${JSON.stringify(note)}`);
        assert.equal(note?.omitted ?? 0, 0, '不省略');
        if (written) assert.ok(note?.replayed, '要写进会话');
        else assert.equal(note?.replayed, undefined);
        await fresh(taken.turnId, agent);
        await say(id, agent, `Remember the codeword ${word}. Reply ok.`, `${agent} 记下`);
        answers[agent] = echo;
      }

      for (const agent of TAKERS.length > 1 ? TAKERS : []) {
        step(`切回 ${agent}：只补离开期间的内容`);
        const before = thread(host.store.recentItems(id, 500).filter(item => item.kind === 'assistant').map(item => item.turnId!).find(turnId => host.store.turn(turnId)?.agent === agent)!);
        const all = host.store.recentItems(id, 500).filter(item => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'command').length;
        const back = await say(id, agent, `List every codeword so far, and what each of the other agents' echo commands printed. Then run \`echo BACK-${agent.toUpperCase()}\` and tell me.`, `${agent} 切回`);
        for (const taker of TAKERS) assert.match(back.answer, new RegExp(CODEWORDS[taker]!));
        for (const [other, echo] of Object.entries(answers)) if (other !== agent) assert.match(back.answer, new RegExp(echo));
        assert.ok(ran(back.turnId, `BACK-${agent.toUpperCase()}`));
        const note = handover(back.turnId);
        console.log(`    交接：${JSON.stringify(note)}`);
        assert.ok(note && note.items! < all / 2, '只补缺少的部分');
        const now = thread(back.turnId);
        if (agent === 'deepseek') assert.equal(now.nativeId, before.nativeId, 'DeepSeek 接在原来的会话后面');
        if (agent === 'opencode') {
          assert.notEqual(now.nativeId, before.nativeId, 'OpenCode 导入为新会话');
          const listed = execFileSync('opencode', ['session', 'list', '--standalone'], { cwd: project, env: { ...process.env, ...openCodeData }, encoding: 'utf8' });
          assert.ok(listed.includes(before.nativeId!), '旧会话还在');
          assert.ok(listed.includes(now.nativeId!));
        }
        await fresh(back.turnId, agent);
        answers[agent] = `BACK-${agent.toUpperCase()}`;
      }

      const failed = logs.filter(line => /history\.failed|summary\.failed|limit\.failed/.test(line));
      assert.deepEqual(failed, []);
    } finally {
      for (const conversation of conversations) await client.call('conversation.delete', { id: conversation }).catch(() => undefined);
    }
  },
  cleanup: () => {
    // Its own commands started OpenCode's background service for the temporary folders.
    try { execFileSync('opencode', ['service', 'stop'], { env: { ...process.env, ...openCodeData }, timeout: 30_000 }); } catch { }
    rmSync(scratch, { recursive: true, force: true });
  }
});
