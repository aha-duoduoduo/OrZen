// End-to-end check of the features added before the GUI, with the real Claude Code, Codex and Pi
// on this machine: single answers and model-written titles, commands by working directory,
// /compact, importing a native session and continuing it, keeping the Mac awake while a turn runs,
// and the gateway balance Pi's provider reports. Uses cheap models.
//
//   [ORZEN_CODEX_PATH=/path/to/codex] node --disable-warning=ExperimentalWarning scripts/features-e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgentDriver } from '../src/contracts/agents.ts';
import type { Log } from '../src/contracts/extensions.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { importer } from '../src/extensions/import/index.ts';
import { keepAwake } from '../src/extensions/keep-awake/index.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { e2eConfig, ended, itemKinds, runE2E, step, turn } from './e2e-client.ts';

const environment = loginEnvironment();
const drivers = (root: string, log: Log): AgentDriver[] => [
  new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
  new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }),
  new PiDriver({ executablePath: null, environment, log })
];
const PI_MODEL = process.env.E2E_PI_MODEL ?? 'newapi/deepseek-v4-flash';

await runE2E('features', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log, agents: drivers(root, log),
    extensions: [titles(), limits(), importer(), keepAwake({ checkMs: 1_000 })]
  }),
  steps: async ({ host, client, project, root, log }) => {
    host.extensions.configure('import', { chatRoots: [] });
    const statuses = (await client.call('agents.list')).agents as { id: string; models: { id: string }[] }[];
    const codexModel = statuses.find(agent => agent.id === 'codex')?.models.find(model => /mini/.test(model.id))?.id ?? null;
    const settings: Record<string, Record<string, string | null>> = {
      'claude-code': { model: 'haiku', effort: null }, codex: { model: codexModel, effort: 'low' }, pi: { model: PI_MODEL, effort: null }
    };
    const run = (conversationId: string, text: string) => turn(client, { conversationId, text }, { timeoutMs: 300_000 });
    const create = async (agent: string, text: string) =>
      (await turn(client, { create: { agent, kind: 'project', cwd: project, ...settings[agent] }, text }, { label: `${agent} 第一轮`, timeoutMs: 300_000 })).conversationId;

    step('单次生成（不带工具、不保存会话）');
    for (const driver of drivers(root, log)) {
      const answer = await driver.generate!({ prompt: 'Reply with only the word PONG.', model: settings[driver.id]!.model ?? null });
      assert.match(answer, /PONG/i, `${driver.id}：${answer}`);
      console.log(`  ${driver.id}：${answer.trim()}`);
      await driver.stop?.();
    }

    step('按工作目录列出命令');
    for (const agent of ['claude-code', 'codex', 'pi']) {
      const { commands } = await client.call('agents.commands', { agent, cwd: project });
      const names = commands.map((command: { name: string }) => command.name);
      assert.ok(names.includes('compact'), `${agent} 没有 compact：${names.join(', ')}`);
      console.log(`  ${agent}：${names.length} 个，含 ${names.slice(0, 6).join('、')}`);
    }

    for (const agent of ['claude-code', 'codex', 'pi']) {
      step(`${agent}：/compact 之后仍记得之前的内容；标题由模型生成`);
      const id = await create(agent, 'Remember the codeword PINE for later. Reply with only OK.');
      const compacted = await run(id, '/compact');
      const kinds = itemKinds(client, compacted.turnId);
      const notice = host.store.recentItems(id, 50).find(item => item.kind === 'notice' && item.turnId === compacted.turnId);
      console.log(`  /compact 这一轮的条目：${kinds.join('、')}${notice ? `（${String(notice.data.text)}）` : ''}`);
      // Pi declines to compact a session this short and says so; the others compact.
      assert.ok(kinds.includes('compaction') || (agent === 'pi' && notice), '没有压缩，也没有说明');
      const recalled = await run(id, 'What codeword did I ask you to remember? Reply with only the codeword.');
      assert.match(recalled.answer, /PINE/i);
      const titled = await client.until(() => {
        const conversation = host.store.conversation(id);
        return conversation?.titleSource === 'generated' && conversation;
      }, '模型生成的标题', 90_000);
      console.log(`  压缩后回答：${recalled.answer}；标题：${titled.title}`);
    }

    for (const agent of ['claude-code', 'codex', 'pi']) {
      step(`${agent}：删除对话后导入它的原生会话，接着做`);
      const id = await create(agent, 'Remember the codeword DELTA for later. Reply with only OK.');
      const nativeId = host.store.latestThreads(id).find(thread => thread.agent === agent)!.nativeId;
      await client.call('conversation.delete', { id });
      const { sessions } = await client.call('import.candidates', { agent, cwd: project, limit: 20 });
      const candidate = sessions.find((session: { nativeId: string }) => session.nativeId === nativeId);
      assert.ok(candidate, `候选里没有 ${nativeId}`);
      assert.equal(candidate.imported, false);
      assert.equal(candidate.folderExists, true);
      const result = await client.call('import.run', { agent, nativeIds: [nativeId] });
      assert.deepEqual(result.failed, []);
      const imported = result.imported[0].conversationId as string;
      await client.call('conversation.watch', { id: imported });
      const turns = host.store.conversationTurns(imported);
      assert.equal(turns.length, 1);
      assert.match(turns[0]!.input.text, /DELTA/);
      assert.ok(turns[0]!.nativeTurnId, '导入的轮次带原生位置');
      const continued = await run(imported, 'What codeword did I ask you to remember? Reply with only the codeword.');
      assert.match(continued.answer, /DELTA/i);
      assert.equal(host.store.latestThreads(imported).find(thread => thread.agent === agent)?.nativeId, nativeId, '在原会话上继续');
      console.log(`  导入 ${turns.length} 轮，标题“${host.store.conversation(imported)?.title}”，继续后回答：${continued.answer}`);
    }

    step('运行时 Mac 不睡眠');
    const working = await create('claude-code', 'Say OK.');
    const awake = () => {
      try {
        return execFileSync('pgrep', ['-f', `caffeinate -i -w ${process.pid}`], { encoding: 'utf8' }).trim() !== '';
      } catch {
        return false;
      }
    };
    const started = await client.call('message.send', {
      requestId: randomUUID(), conversationId: working,
      text: 'Use the Bash tool to run `sleep 8`. Reply with only DONE.'
    });
    await client.until(() => awake(), '运行时启动 caffeinate', 60_000);
    console.log('  运行中：caffeinate 已启动');
    await ended(client, started.turnId, '这一轮结束', { timeoutMs: 300_000 });
    await client.until(() => !awake(), '空闲后释放 caffeinate', 30_000);
    console.log('  空闲后：caffeinate 已结束');

    step('Pi 所用网关的余额');
    const pi = (await client.call('limits.get', { agent: 'pi', refresh: true })).agents[0];
    assert.ok(pi?.limits?.balances?.length, '没有余额');
    console.log(`  ${pi.limits.balances.map((entry: { label: string; used: number; remaining: number | null }) =>
      `${entry.label}：已用 $${entry.used.toFixed(4)}，剩余 ${entry.remaining === null ? '不限' : `$${entry.remaining.toFixed(2)}`}`).join('；')}`);
  }
});
