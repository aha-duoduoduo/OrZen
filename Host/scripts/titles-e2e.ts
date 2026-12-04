// End-to-end check of automatic titles with the real agents on this machine: each conversation is
// titled within its own Harness, by the Harness itself when it names its sessions (Claude Code,
// Antigravity, OpenCode), else with its light model (Codex, DeepSeek), and titling again asks its
// light model, else its default one. Sends only made-up text. Pass the agents to try, by id; all
// but DeepSeek, which bills by use, by default.
//
//   node --disable-warning=ExperimentalWarning scripts/titles-e2e.ts [claude-code codex antigravity opencode deepseek]
import assert from 'node:assert/strict';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { openCodeAgent } from '../src/agents/acp/opencode.ts';
import { deepSeekAgent } from '../src/agents/acp/deepseek.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import type { AgentDriver, AgentStatus } from '../src/contracts/agents.ts';
import type { Log } from '../src/contracts/extensions.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { e2eConfig, runE2E, step, turn } from './e2e-client.ts';

const environment = loginEnvironment();
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : ['claude-code', 'codex', 'antigravity', 'opencode'];
/// The model each conversation runs; its light one when not given. E2E_AGY_MODEL for an account
/// whose usage of Antigravity's default model is used up.
const models: Record<string, string | undefined> = { 'claude-code': 'haiku', antigravity: process.env.E2E_AGY_MODEL };

async function drivers(root: string, log: Log): Promise<AgentDriver[]> {
  const acp = { environment, hostVersion: hostVersion(), dataDirectory: root, log };
  const antigravity = await antigravityAgent(environment, { dataDirectory: root, log });
  const openCode = await openCodeAgent(environment);
  const deepSeek = await deepSeekAgent(environment);
  return [
    new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
    new CodexDriver({ executablePath: null, environment, hostVersion: hostVersion(), log }),
    ...antigravity ? [new AcpDriver(antigravity, acp)] : [],
    ...openCode ? [new AcpDriver(openCode, acp)] : [],
    ...deepSeek ? [new AcpDriver(deepSeek, acp)] : []
  ].filter(driver => wanted.includes(driver.id));
}

await runE2E('titles', {
  start: async ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log, agents: await drivers(root, log), extensions: [titles()]
  }),
  steps: async ({ host, client, project, logs }) => {
    const statuses = (await client.call('agents.list')).agents as AgentStatus[];
    const events = (conversationId: string) => logs.map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(entry => entry.conversationId === conversationId && String(entry.event).startsWith('titles.'));

    const check = async (agent: string): Promise<string | null> => {
      const status = statuses.find(entry => entry.id === agent);
      if (!status?.available) {
        console.log(`  ${agent}：不可用，跳过`);
        return null;
      }
      const light = status.models.find(model => model.light)?.id ?? null;
      step(`${status.name}（便宜模型：${light ?? '没有'}，自己起标题：${status.capabilities.titles ? '是' : '否'}）`);
      const { conversationId } = await turn(client, {
        create: { agent, kind: 'project', cwd: project, ...models[agent] ? { model: models[agent] } : light ? { model: light } : {} },
        text: '把紫色茶壶的齿轮排序改成按重量从小到大。这是一句测试，不要查看文件、不要运行命令，只回答一个字：好'
      }, { label: `${status.name} 第一轮`, timeoutMs: 300_000, allowed: new Set() });
      made.push(conversationId);
      await client.until(() => host.store.conversation(conversationId)?.titleSource === 'generated', '起好标题', 90_000);
      const first = events(conversationId);
      console.log(`  标题：${host.store.conversation(conversationId)!.title}`);
      console.log(`  怎么起的：${JSON.stringify(first)}`);
      if (status.capabilities.titles) assert.ok(first.some(entry => entry.event === 'titles.named'), '应是这一家自己起的');
      else assert.deepEqual(first.map(entry => [entry.agent, entry.model]), [[agent, light]]);
      assert.ok(first.every(entry => entry.agent === undefined || entry.agent === agent), '跨到了别家');

      // The account may have no usage left for the model: that fails, and the title stays.
      const again = await client.call('titles.regenerate', { conversationId }).then(
        (answer: { title: string }) => answer.title, (error: Error) => `失败（${error.message}），标题仍是 ${host.store.conversation(conversationId)!.title}`);
      const asked = events(conversationId).filter(entry => entry.event === 'titles.asked').at(-1);
      console.log(`  重新生成：${again}，用 ${asked?.agent} 的 ${asked?.model ?? '默认模型'}`);
      assert.deepEqual([asked?.agent, asked?.model], [agent, light]);
      return conversationId;
    };

    // Deleted at the end, Claude Code's and Codex's records of their sessions with them.
    const made: string[] = [];
    try {
      for (const agent of wanted) await check(agent);
    } finally {
      for (const id of made) await client.call('conversation.delete', { id }).catch(() => undefined);
    }
  }
});
