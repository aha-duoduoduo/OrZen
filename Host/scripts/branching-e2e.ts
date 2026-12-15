// End-to-end check of going back, editing a message and forking, with the real Claude Code, Codex,
// Pi and Antigravity on this machine. Each agent remembers codewords; after a rewind it must not know the one
// that was set aside, and the Host must have branched the agent's own session rather than handed
// the history over. Claude also writes a file, which the snapshots put back. Uses cheap models.
//
//   [ORZEN_CODEX_PATH=/path/to/codex] [E2E_AGENTS=claude-code,codex,pi,antigravity] node --disable-warning=ExperimentalWarning scripts/branching-e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { checkpoints } from '../src/extensions/checkpoints/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { e2eConfig, ended, runE2E, step, turn } from './e2e-client.ts';

const LIST = 'List every codeword I have asked you to remember in this conversation, comma separated, and nothing else.';

await runE2E('branching', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const antigravity = await antigravityAgent(environment, { dataDirectory: root, log });
    return startHost({
      config: e2eConfig(root, project, token),
      log,
      agents: [
        new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }),
        new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }),
        new PiDriver({ executablePath: null, environment, log }),
        ...(antigravity ? [new AcpDriver(antigravity, { environment, hostVersion: hostVersion(), dataDirectory: root, log })] : [])
      ],
      extensions: [handoff(), checkpoints()]
    });
  },
  steps: async ({ host, client, project, logs }) => {
    execFileSync('git', ['-C', project, 'init', '-q']);
    writeFileSync(join(project, 'README.md'), 'test project\n');
    execFileSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'start', '--allow-empty']);
    const statuses = (await client.call('agents.list')).agents as { id: string; available: boolean; models: { id: string }[] }[];
    const codexModel = statuses.find(agent => agent.id === 'codex')?.models.find(model => /mini/.test(model.id))?.id
      ?? statuses.find(agent => agent.id === 'codex')?.models[0]?.id ?? null;
    const settings: Record<string, { model: string | null; effort: string | null; permissionMode: string | null }> = {
      'claude-code': { model: process.env.E2E_MODEL ?? 'haiku', effort: null, permissionMode: 'acceptEdits' },
      codex: { model: codexModel, effort: 'low', permissionMode: null },
      pi: { model: process.env.E2E_PI_MODEL ?? 'newapi/deepseek-v4-flash', effort: null, permissionMode: null },
      antigravity: { model: null, effort: null, permissionMode: null }
    };
    const wanted = (process.env.E2E_AGENTS ?? 'claude-code,codex,pi,antigravity').split(',');

    const run = (conversationId: string, text: string) => turn(client, { conversationId, text }, { timeoutMs: 300_000 });
    const codewords = (answer: string) => ['ALPHA', 'BETA', 'GAMMA'].filter(word => answer.toUpperCase().includes(word));
    /// The agent's newest session is a branch the Host made, not a fresh one that only got the history.
    const branched = (conversationId: string, agent: string) => {
      const thread = host.store.latestThreads(conversationId).find(entry => entry.agent === agent);
      assert.ok(thread?.branchedFrom && thread.nativeId, `${agent} 没有原生分支：${logs.filter(line => line.includes('branch.failed')).join('；')}`);
      return thread.nativeId;
    };

    for (const agent of wanted) {
      if (!statuses.find(entry => entry.id === agent)?.available) {
        console.log(`\n跳过 ${agent}：不可用`);
        continue;
      }
      step(`${agent}：记住两个暗号，回到第二个之前`);
      const first = await client.call('message.send', {
        requestId: randomUUID(), create: { agent, kind: 'project', cwd: project, ...settings[agent] },
        text: 'Remember the codeword ALPHA for later. Reply with only OK.'
      });
      const id = first.conversationId as string;
      await client.call('conversation.watch', { id });
      await ended(client, first.turnId, '第一轮', { timeoutMs: 300_000 });
      const second = await run(id, 'Also remember the codeword BETA for later. Reply with only OK.');
      const original = host.store.latestThreads(id).find(entry => entry.agent === agent)!.nativeId!;
      await client.call('conversation.rewind', { id, turnId: second.turnId });
      const afterRewind = await run(id, LIST);
      assert.deepEqual(codewords(afterRewind.answer), ['ALPHA'], `回退后的回答：${afterRewind.answer}`);
      const branch = branched(id, agent);
      assert.notEqual(branch, original);
      console.log(`  回退后记得：${afterRewind.answer}（原生会话 …${original.slice(-8)} → 分支 …${branch.slice(-8)}）`);

      step(`${agent}：编辑后重来`);
      const edited = await client.call('conversation.rewind', { id, turnId: afterRewind.turnId, text: 'Now also remember the codeword GAMMA. Reply with only OK.' });
      await ended(client, edited.sent.turnId, '编辑后的一轮', { timeoutMs: 300_000 });
      const afterEdit = await run(id, LIST);
      assert.deepEqual(codewords(afterEdit.answer), ['ALPHA', 'GAMMA'], `编辑后的回答：${afterEdit.answer}`);
      console.log(`  编辑后记得：${afterEdit.answer}`);

      step(`${agent}：从第一轮分出新对话`);
      const fork = await client.call('conversation.fork', { id, throughTurnId: first.turnId, title: `${agent} 分支` });
      await client.call('conversation.watch', { id: fork.id });
      const inFork = await run(fork.id, LIST);
      assert.deepEqual(codewords(inFork.answer), ['ALPHA'], `分支里的回答：${inFork.answer}`);
      branched(fork.id, agent);
      const again = await run(id, LIST);
      assert.deepEqual(codewords(again.answer), ['ALPHA', 'GAMMA'], `原对话不受分支影响：${again.answer}`);
      console.log(`  分支里记得：${inFork.answer}；原对话仍记得：${again.answer}`);

      if (agent === 'claude-code') {
        step('claude-code：写文件，再连同文件回到这一轮之前');
        const wrote = await run(id, 'Use the Write tool to create notes.txt in the current directory containing exactly hello. Then reply with only DONE.');
        assert.ok(existsSync(join(project, 'notes.txt')));
        const item = await client.until(() => host.store.recentItems(id, 80).find(entry => entry.kind === 'x.checkpoints.turn' && entry.turnId === wrote.turnId), '这一轮的文件快照');
        assert.deepEqual((item.data.files as { path: string; status: string }[]).map(file => `${file.status} ${file.path}`), ['A notes.txt']);
        const preview = await client.call('checkpoints.restore', { conversationId: id, turnId: wrote.turnId });
        assert.deepEqual(preview.files.map((file: { path: string }) => file.path), ['notes.txt']);
        await client.call('checkpoints.restore', { conversationId: id, turnId: wrote.turnId, confirm: true });
        await client.call('conversation.rewind', { id, turnId: wrote.turnId });
        assert.ok(!existsSync(join(project, 'notes.txt')), '文件已还原');
        const afterRestore = await run(id, 'Does notes.txt exist in the current directory? Check with a tool, then reply with only YES or NO.');
        assert.match(afterRestore.answer, /NO/i);
        console.log(`  快照记录 A notes.txt，还原后文件不在，Claude 确认：${afterRestore.answer}`);
      }
    }

    const failures = logs.filter(line => line.includes('branch.failed'));
    assert.deepEqual(failures, [], '分支失败过');
  }
});
