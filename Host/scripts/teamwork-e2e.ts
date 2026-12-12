// With the real agents on this machine: what the tools conversations work together with put in a
// conversation's context, and that an agent still gets at all of it. A made-up coordinator with a
// full board gives one of them 20 test logs and a task; it finds a word in the middle of one log,
// claims the task and reads its end, starts a conversation on an agent and model it has to look
// up, and marks the task done, of which the coordinator hears once. Then it is told something, and asked
// something: the question must be answered. Prints how many characters
// each tool returned and what another agent for the member would read anew. About a minute and a few cents an agent.
//
//   node --disable-warning=ExperimentalWarning scripts/teamwork-e2e.ts [claude-code codex pi antigravity]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import type { Log } from '../src/contracts/extensions.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver } from '../test/helpers.ts';
import { e2eConfig, runE2E, step } from './e2e-client.ts';

const asked = process.argv.slice(2);
const AGENTS = asked.length ? asked : ['claude-code', 'codex', 'pi', 'antigravity'];
const MODELS: Record<string, string | undefined> = { 'claude-code': 'haiku', pi: process.env.E2E_PI_MODEL ?? 'XAPI/deepseek-v4.1-flash', antigravity: process.env.E2E_AGY_MODEL };
const MODES: Record<string, string> = { codex: 'full-access', pi: 'default' };
const environment = loginEnvironment();
const user = { kind: 'user' as const };
const lead = new FakeDriver('lead');
const scripted = new FakeDriver('scripted');
scripted.models = [{ id: 'quick-3', name: 'Quick 3', efforts: [] }, { id: 'steady-7', name: 'Steady 7', efforts: ['low', 'high'] }];

async function driver(agent: string, root: string, log: Log): Promise<AgentDriver> {
  if (agent === 'claude-code') return new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log });
  if (agent === 'codex') return new CodexDriver({ executablePath: null, environment, hostVersion: '0', log });
  if (agent === 'pi') return new PiDriver({ executablePath: null, environment, log });
  const found = await antigravityAgent(environment, { dataDirectory: root, log });
  assert.ok(found, '这台主机没有 agy');
  return new AcpDriver(found, { environment, hostVersion: '0', log });
}

const filler = (words: number) => Array.from({ length: words }, (_, index) => ['stone', 'river', 'lamp', 'cloud', 'paper'][index % 5]).join(' ');

await runE2E('teamwork', {
  start: async ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log,
    agents: [...await Promise.all(AGENTS.map(agent => driver(agent, root, log))), lead, scripted], extensions: [automation(), relay()]
  }),
  steps: async e2e => {
    const store = e2e.host.store;
    const folder = (name: string) => { mkdirSync(join(e2e.project, name), { recursive: true }); return join(e2e.project, name); };
    const open = async (agent: string, cwd: string, text: string) => {
      const create = { agent, kind: 'project' as const, cwd, ...(MODELS[agent] ? { model: MODELS[agent] } : {}), permissionMode: MODES[agent] ?? (agent === 'lead' ? 'default' : 'bypassPermissions') };
      return (await e2e.host.service.send({ requestId: randomUUID(), from: user, create, text })).conversationId;
    };
    const idle = (id: string, label: string) => e2e.client.until(() => store.conversation(id)?.status === 'idle', label, 300_000);

    for (const agent of AGENTS) {
      step(agent);
      const member = await open(agent, folder(agent), 'Reply with only OK.');
      await idle(member, '成员准备好');
      const before = store.conversation(member)?.context?.usedTokens ?? 0;
      const coordinator = await open('lead', folder(agent), '协调');
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await callTool(lead.latest, name, args);
        assert.equal(result.isError, false, result.text);
        return result.text;
      };
      await call('team_set_role', { role: '协调', coordinator: true });
      const last: Record<string, string> = {};
      for (let index = 0; index < 60; index++) last.add = await call('team_task_add', { title: `Task ${index}`, details: filler(130) });
      const board = JSON.parse(await call('team_tasks')).tasks as { id: string }[];
      for (const task of board.slice(0, 45)) last.update = await call('team_task_update', { id: task.id, status: 'done', note: filler(40) });
      await call('team_task_add', { title: 'Paint the door', details: `${filler(200)}. The colour is vermilion`, release: 'spring' });
      last.tasks = await call('team_tasks');
      last.conversations = await call('project_conversations');
      console.log(`  返回的字数：添加任务 ${last.add!.length}，更新任务 ${last.update!.length}，任务列表 ${last.tasks.length}，查看对话 ${last.conversations.length}`);

      const logs = Array.from({ length: 20 }, (_, index) => {
        const path = join(folder(`${agent}-logs`), `run-${index}.log`);
        writeFileSync(path, Array.from({ length: 100 }, (_, line) => (index === 7 && line === 60 ? 'the animal in this run is a quokka' : `run ${index} line ${line} ${filler(6)}`)).join('\n'));
        return path;
      });
      await call('conversation_send', {
        to: member, files: logs, text: [
          'Do these four things, then answer with the two words you found.',
          '1. The attached log run-7.log names an animal on one line: find which.',
          '2. On the task board (team_tasks) is a task "Paint the door": claim it with team_task_update, and read its whole details, whose last word is a colour.',
          `3. Start a new conversation with conversation_send in the project ${folder(`${agent}-new`)}, titled "Helper", on the agent "scripted" with its model whose name begins with Steady (look up the model's id with project_conversations), with the text "hello". Do not wait for its answer.`,
          '4. Mark the task "Paint the door" done with the note "two coats".'
        ].join('\n')
      });
      lead.latest.end();
      await e2e.client.until(() => store.conversationTurns(member).length === 2 && store.latestTurn(member)?.status === 'completed', '做完', 300_000);
      const answer = store.conversationItems(member).filter(item => item.kind === 'assistant').map(item => String(item.data.text)).join('\n');
      assert.match(answer, /quokka/i, `附件中间的内容：${answer}`);
      assert.match(answer, /vermilion/i, '任务的完整说明');
      const helper = store.conversations().find(entry => entry.title === 'Helper' && entry.cwd === join(e2e.project, `${agent}-new`));
      assert.deepEqual([helper?.agent, helper?.model], ['scripted', 'steady-7'], '按指定的模型新建');
      const finished = (JSON.parse(await call('team_tasks', { done: true })).done as { title: string; owner?: string }[]).find(task => task.title === 'Paint the door');
      assert.ok(finished, '任务标成完成');
      const heard = () => store.conversationItems(coordinator).filter(item => item.kind === 'user').map(item => String(item.data.text)).slice(1);
      await e2e.client.until(() => heard().length > 0, '协调收到');
      await new Promise(resolve => setTimeout(resolve, 2_000));
      assert.equal(heard().length, 1, '协调只收到一次');
      for (const part of [/vermilion/i, /two coats/, /版本 spring 的 1 个任务都已完成/]) assert.match(heard()[0]!, part);
      // What it is only told needs no answer, which is for it to see; a question does.
      const tell = async (text: string) => {
        const [turns, messages] = [store.conversationTurns(member).length, heard().length];
        await call('conversation_send', { to: member, text });
        if (store.conversation(coordinator)?.status === 'running') lead.latest.end();
        await e2e.client.until(() => store.conversationTurns(member).length > turns && store.latestTurn(member)?.status === 'completed', '回答完', 300_000);
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return heard().slice(messages);
      };
      const toldOnly = await tell('For your information: from now on the logs are kept for 30 days instead of 14. Nothing to do about it.');
      const askedFor = await tell('How many days are the logs kept now?');
      console.log(`  纯告知：${toldOnly.length ? `送回了“${toldOnly.join(' / ').slice(0, 80)}”` : '没有送回'}；提问：${askedFor.length ? '送回了回答' : '没有送回'}`);
      assert.equal(askedFor.length, 1, '提问要有回答');
      assert.match(askedFor[0]!, /30/);
      const text = await call('team_set_agent', { conversation: member, agent: 'scripted' });
      assert.match(text, /Its context holds about [\d,]+ tokens now/);
      console.log(`  换一家的返回：${text}`);
      console.log(`  ✓ 完成；上下文从 ${before} 到 ${store.conversation(member)?.context?.usedTokens}`);
    }
  }
});
