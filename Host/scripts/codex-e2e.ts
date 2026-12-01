// End-to-end check against the real Codex CLI on this machine (`codex app-server`). It starts a
// Host on a free port with a temporary data directory, so a running Host is not touched, and uses
// low reasoning effort to keep it quick. Threads it creates are stored in ~/.codex as usual.
//
//   [ORZEN_CODEX_PATH=/path/to/codex] node --disable-warning=ExperimentalWarning scripts/codex-e2e.ts
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import {
  callsHostTool, describeTurn, e2eConfig, itemKinds, recallsFile, runE2E, secretTool, step, steersTurn, stopsTurn, turn, type Message
} from './e2e-client.ts';

const EFFORT = process.env.E2E_EFFORT ?? 'low';
const tool = secretTool();

await runE2E('codex', {
  start: ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token),
    log,
    agents: [new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment: loginEnvironment(), hostVersion: hostVersion(), log })],
    extensions: [tool.extension]
  }),
  steps: async e2e => {
    let { host, client } = e2e;
    const { project } = e2e;
    let conversationId = '';
    try {
      await client.call('sync', { since: 0 });

      step('探测 Codex');
      const codex = (await client.call('agents.list')).agents.find((agent: Message) => agent.id === 'codex');
      assert.equal(codex?.available, true, codex?.reason ?? '不可用');
      const model = process.env.E2E_MODEL ?? codex.models[0].id;
      console.log(`  版本 ${codex.version}，模型 ${codex.models.map((entry: Message) => entry.id).join(', ')}；使用 ${model}，强度 ${EFFORT}`);

      step('只读模式下写文件，经审批后写入');
      const answered = new Set<string>();
      const first = await turn(client, {
        create: { agent: 'codex', kind: 'project', cwd: project, model, effort: EFFORT, permissionMode: 'read-only' },
        text: 'Create a file named hello.txt in the current directory containing exactly the word orb. Then reply with one short sentence.'
      }, { label: '第一轮结束', allowed: answered });
      conversationId = first.conversationId;
      assert.ok(answered.size > 0, '没有出现审批请求');
      assert.ok(existsSync(join(project, 'hello.txt')), '文件没有写入');
      assert.equal(readFileSync(join(project, 'hello.txt'), 'utf8').trim(), 'orb');
      console.log(`  文件已写入，条目种类 ${itemKinds(client, first.turnId).join('、')}`);
      console.log(`  ${describeTurn(host.store.turn(first.turnId))}`);
      const recorded = host.store.turn(first.turnId)!;
      assert.ok(recorded.usage?.length && recorded.nativeTurnId && recorded.agentVersion, '轮次缺少用量、原生编号或版本');

      await callsHostTool(client, conversationId, tool);
      await steersTurn(client, conversationId, {
        text: 'Write a detailed 600-word essay about the history of lighthouses. Do not run any commands.', steer: 'Stop the essay now. Reply with only the word STEERED.'
      });
      await stopsTurn(client, conversationId, 'Write a 800-word story about a robot. Do not run any commands.');

      step('Host 重启后续接同一个 Codex 线程');
      ({ host, client } = await e2e.restart());
      await recallsFile(client, conversationId);
      console.log(`  上下文用量：${JSON.stringify(host.store.conversation(conversationId)?.context)}`);
    } catch (error) {
      // The turns and items of the conversation, as the Host recorded them.
      for (const recorded of conversationId ? host.store.recentTurns(conversationId, 10) : []) console.error('turn', recorded.id, recorded.status, recorded.failure?.message ?? '');
      for (const item of conversationId ? host.store.recentItems(conversationId, 30) : []) console.error('item', item.turnId, item.kind, item.status, JSON.stringify(item.data).slice(0, 160));
      throw error;
    }
  }
});
