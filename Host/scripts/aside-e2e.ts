// End-to-end check of side questions with the real agents on this machine, in conversations made
// up here: answered before the agent has started, on a branch of the agent's own session that holds
// what the conversation had finished and not what it is doing, in the conversation's permission mode
// also once that changes. Prints how long each part takes. Uses cheap models; about a minute an agent.
//
//   [ORZEN_CODEX_PATH=/path/to/codex] [E2E_AGENTS=antigravity,claude-code,codex,pi] node --disable-warning=ExperimentalWarning scripts/aside-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { aside } from '../src/extensions/aside/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { assistantTexts, e2eConfig, ended, finished, runE2E, step, turn, turnOutcome } from './e2e-client.ts';

/// Each agent's mode that asks nothing and the one that asks first, and a cheap model of its.
const AGENTS: Record<string, { full: string; ask: string; model: RegExp | null }> = {
  antigravity: { full: 'bypassPermissions', ask: 'default', model: /low$/ },
  'claude-code': { full: 'bypassPermissions', ask: 'default', model: /^haiku$/ },
  codex: { full: 'full-access', ask: 'read-only', model: /mini/ },
  pi: { full: 'default', ask: 'ask', model: /deepseek/ }
};
/// The question shows once the Host has answered; more than this is waiting for something.
const ANSWER_MS = 500;
const LIST = 'Without any tools: list every code word you were told in this conversation, comma separated, and nothing else.';

await runE2E('aside', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const antigravity = await antigravityAgent(environment, { dataDirectory: root, log });
    return startHost({
      config: e2eConfig(root, project, token), log, extensions: [aside(), handoff()],
      agents: [
        ...(antigravity ? [new AcpDriver(antigravity, { environment, hostVersion: hostVersion(), dataDirectory: root, log })] : []),
        new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
        new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }),
        new PiDriver({ executablePath: null, environment, log })
      ]
    });
  },
  steps: async ({ host, client, project, logs }) => {
    const statuses = (await client.call('agents.list')).agents as { id: string; available: boolean; models: { id: string }[] }[];
    for (const agent of (process.env.E2E_AGENTS ?? Object.keys(AGENTS).join(',')).split(',')) {
      const { full, ask: asking, model } = AGENTS[agent]!;
      const status = statuses.find(entry => entry.id === agent);
      if (!status?.available) {
        console.log(`\n跳过 ${agent}：不可用`);
        continue;
      }
      step(agent);
      const main = await client.call('message.send', {
        requestId: randomUUID(), text: 'This is a test. Remember the code word ALPHA. Reply only OK.',
        create: { agent, kind: 'project', cwd: project, permissionMode: full, model: model ? status.models.find(entry => model.test(entry.id))?.id ?? null : null }
      });
      const id = main.conversationId as string;
      await client.call('conversation.watch', { id });
      await ended(client, main.turnId, '主对话', { timeoutMs: 120_000 });

      const ask = async (label: string, text: string, context = true) => {
        const began = Date.now();
        const asked = await client.call('aside.ask', { conversationId: id, text, context });
        const answered = Date.now() - began;
        const allowed = new Set<string>();
        await client.call('conversation.watch', { id: asked.conversationId });
        await ended(client, asked.turnId, label, { allowed, timeoutMs: 180_000 });
        const answer = assistantTexts(client, asked.turnId).join(' ').trim();
        console.log(`  ${label}：${answered} 毫秒后显示，${((Date.now() - began) / 1000).toFixed(1)} 秒回答完，询问 ${allowed.size} 次：${answer.slice(0, 80)}`);
        assert.equal(host.store.turn(asked.turnId)!.status, 'completed', turnOutcome(client, asked.turnId));
        assert.ok(answered < ANSWER_MS, `等了 ${answered} 毫秒才显示`);
        return { id: asked.conversationId as string, answer, requests: allowed.size };
      };
      const words = (answer: string) => ['ALPHA', 'BRAVO'].filter(word => answer.toUpperCase().includes(word));
      const create = (file: string) => `Create a file named ${file} in the current directory containing exactly hello. Then reply only DONE.`;

      // While it runs: what it is doing is not in the side question.
      const going = await client.call('message.send', {
        requestId: randomUUID(), conversationId: id, text: 'Remember the code word BRAVO too. Then run exactly this shell command in the foreground: sleep 15 . Then reply only OK.'
      });
      const during = await ask('主对话运行时', LIST);
      assert.deepEqual(words(during.answer), ['ALPHA']);
      assert.ok(!finished(host.store.turn(going.turnId)?.status), '主对话还在运行');
      await ended(client, going.turnId, '主对话第二轮', { timeoutMs: 120_000 });

      const after = await ask('主对话空闲时', LIST);
      assert.deepEqual(words(after.answer), ['ALPHA', 'BRAVO']);
      // Pi says where a turn is only once it ended, so its session is not cut before one that runs.
      for (const side of agent === 'pi' ? [after] : [during, after]) {
        assert.ok(host.store.latestThreads(side.id).some(thread => thread.branchedFrom), `没有用原生分支：${logs.filter(line => line.includes('branch.failed')).join('；')}`);
        assert.ok(!host.store.recentItems(side.id, 50).some(item => item.kind === 'x.handoff.context'), '不用再交接');
      }

      const writes = await ask('完全放开时写文件', create(`${agent}-a.txt`));
      assert.equal(writes.requests, 0);
      assert.ok(existsSync(join(project, `${agent}-a.txt`)));
      const fresh = await ask('不带内容，写文件', create(`${agent}-b.txt`), false);
      assert.equal(fresh.requests, 0);

      await client.call('conversation.update', { id, permissionMode: asking });
      await client.until(() => [writes, fresh].every(side => host.store.conversation(side.id)!.permissionMode === asking), '旁问跟着换权限');
      // A command: Antigravity 1.5.29 asks nothing about files in the system's temporary folder, where this project is.
      const allowed = new Set<string>();
      const followed = await turn(client, { conversationId: writes.id, text: `Run exactly this shell command: touch ${agent}-c.txt . Then reply only DONE.` }, { allowed, timeoutMs: 180_000 });
      console.log(`  主对话改成逐项确认后追问：询问 ${allowed.size} 次：${followed.answer.slice(0, 80)}`);
      assert.ok(allowed.size > 0, '应该先问');
    }
  }
});
