// End-to-end check of the agents' own records when a conversation moves to another folder and when
// it is deleted, with the real Claude Code (cheapest model) and Codex on this machine. It starts a
// Host on a free port with a temporary data directory. Each agent: a conversation in folder A
// learns a word, moves to folder B, must still know the word there (its native session went
// along, and the agent lists it there), goes back one turn (a branch from the moved session), and
// is deleted; its native sessions must be gone, so nothing it made is left in ~/.claude or ~/.codex.
//
//   node --disable-warning=ExperimentalWarning scripts/sessions-e2e.ts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { claudeHome, projectFolder, sessionFile } from '../src/agents/claude/session-files.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { e2eConfig, runE2E, step, turn, type Message } from './e2e-client.ts';

const home = claudeHome(process.env);
// The folder conversations move to; the run's project is the one they start in.
const second = realpathSync(mkdtempSync(join(tmpdir(), 'orzen-sessions-b-')));
let codex: CodexDriver;

await runE2E('sessions', {
  start: ({ root, project, token, log }) => {
    codex = new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment: loginEnvironment(), hostVersion: hostVersion(), log });
    const claude = new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: loginEnvironment(), log });
    return startHost({ config: e2eConfig(root, project, token), log, agents: [claude, codex] });
  },
  steps: async ({ host, client, project: first, logs }) => {
    const made: string[] = [];
    const nativeIds = (conversationId: string) => host.store.conversationThreads(conversationId).map(thread => thread.nativeId!).filter(Boolean);
    await client.call('sync', { since: 0 });
    try {
      const agents = (await client.call('agents.list')).agents as Message[];

      // E2E_AGENTS=codex runs one of them.
      for (const agent of (process.env.E2E_AGENTS ?? 'claude-code,codex').split(',')) {
        const status = agents.find(entry => entry.id === agent);
        assert.equal(status?.available, true, status?.reason ?? `${agent} 不可用`);
        const model = agent === 'claude-code' ? 'haiku' : (status!.models.find((entry: Message) => /mini/.test(entry.id)) ?? status!.models[0]).id;
        const word = `PELICAN-${randomBytes(2).toString('hex').toUpperCase()}`;

        step(`${agent}（${model}）：在 A 里记住 ${word}`);
        const learned = await turn(client, {
          text: `Remember the code word ${word}. Reply with just OK.`, create: { agent, kind: 'project', cwd: first, model, ...(agent === 'codex' ? { effort: 'low' } : {}) }
        });
        const id = learned.conversationId;
        made.push(id);
        const before = nativeIds(id)[0]!;
        if (agent === 'claude-code') {
          const file = await sessionFile(home, before);
          assert.equal(file && dirname(file), projectFolder(home, first), `会话记录在 ${file}`);
        }

        step('移到 B');
        const moved = await client.call('conversation.move', { id, cwd: second });
        assert.equal(moved.conversation.cwd, second);
        assert.deepEqual(moved.failed, [], logs.filter(line => line.includes('failed')).join('\n'));
        const after = nativeIds(id).at(-1)!;
        if (agent === 'claude-code') {
          assert.equal(after, before, 'Claude Code 的会话编号不变');
          assert.equal(dirname((await sessionFile(home, after))!), projectFolder(home, second), '会话记录在 B 的文件夹里');
          assert.equal(existsSync(join(projectFolder(home, first), `${before}.jsonl`)), false, 'A 的文件夹里不再有它');
        } else {
          assert.notEqual(after, before, 'Codex 的线程是一份新的副本');
          assert.equal((await codex.readSession(after)).cwd, second, '新线程在 B 里');
        }
        console.log(`  原生会话 ${before} → ${after}`);

        step('在 B 里问刚才的词');
        const recalled = await turn(client, { conversationId: id, text: 'What was the code word? Reply with just the word.' });
        assert.match(recalled.answer, new RegExp(word), `回答：${recalled.answer}`);
        console.log(`  回答 ${recalled.answer.trim()}`);
        if (agent === 'codex') {
          const listed = async (cwd: string) => (await codex.listSessions({ limit: 50, cwd })).map(session => session.nativeId);
          console.log(`  Codex 的列表：B 下有副本 ${(await listed(second)).includes(after)}，A 下还有旧线程 ${(await listed(first)).includes(before)}`);
          assert.ok((await listed(second)).includes(after), 'Codex 把副本列在 B 下');
          assert.ok(!(await listed(first)).includes(before), '旧线程已归档，不再列在 A 下');
        }

        step('回退最后一轮：从移过来的会话分支');
        await client.call('conversation.rewind', { id, turnId: recalled.turnId });
        const failedBranch = logs.filter(line => line.includes('branch.failed'));
        assert.deepEqual(failedBranch, [], '分支失败');
        const again = await turn(client, { conversationId: id, text: 'What was the code word? Reply with just the word.' });
        assert.match(again.answer, new RegExp(word), `回退后回答：${again.answer}`);
        const sessions = nativeIds(id);
        console.log(`  回退后的原生会话 ${sessions.join('、')}，回答 ${again.answer.trim()}`);

        step('删除对话：它的原生会话都不在了');
        await client.call('conversation.delete', { id });
        made.pop();
        for (const nativeId of new Set(sessions)) {
          if (agent === 'claude-code') assert.equal(await sessionFile(home, nativeId), null, `${nativeId} 的记录还在`);
          else await assert.rejects(codex.readSession(nativeId), `${nativeId} 还在`);
        }
        assert.deepEqual(logs.filter(line => line.includes('session.delete.failed')), []);
        console.log(`  删除了 ${new Set(sessions).size} 个原生会话`);
      }
    } finally {
      for (const id of made) await host.service.delete(id).catch(() => undefined);
    }
  },
  cleanup: ({ project }) => {
    rmSync(second, { recursive: true, force: true });
    // Claude Code's folders for the two: their sessions are gone, the memory it starts for a folder
    // is left.
    for (const folder of [projectFolder(home, project), projectFolder(home, second)]) rmSync(folder, { recursive: true, force: true });
  }
});
