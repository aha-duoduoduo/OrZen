// End-to-end check that deleting a conversation deletes the session its agent kept, with the real
// Antigravity, OpenCode and DeepSeek Harness on this machine: a made-up conversation and a branch
// of it; the first is deleted, the branch must go on; then the branch is. A title's session goes
// too. DeepSeek and OpenCode keep their sessions in temporary folders (DeepSeek reads this
// machine's key through links, so it is not read here); OpenCode asks a stand-in model served here.
// Antigravity uses this machine's account, and only the sessions made here are deleted.
// E2E_AGENTS names some of them, as `deepseek,antigravity`.
//
//   node --disable-warning=ExperimentalWarning scripts/delete-e2e.ts
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { deepSeekAgent } from '../src/agents/acp/deepseek.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { openCodeAgent } from '../src/agents/acp/opencode.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { hostVersion } from '../src/server/version.ts';
import { e2eConfig, runE2E, step, turn } from './e2e-client.ts';

const MODELS: Record<string, string | null> = { deepseek: null, opencode: 'standin/echo', antigravity: 'gemini-4-hydrogen' };
const AGENTS = (process.env.E2E_AGENTS ?? 'deepseek,opencode,antigravity').split(',');

const scratch = mkdtempSync(join(tmpdir(), 'orzen-delete-'));
const dshHome = join(scratch, 'dsh');
mkdirSync(join(dshHome, 'profiles'), { recursive: true });
for (const name of ['.env', 'cordis.patch.yml']) symlinkSync(join(homedir(), '.dsh', name), join(dshHome, name));
cpSync(join(homedir(), '.dsh', 'profiles', 'acp'), join(dshHome, 'profiles', 'acp'), { recursive: true });
/// Says the code word when asked for it and the history it is sent has it, else OK.
const model = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; }).on('end', () => {
    const content = body.includes('TANGO') && /What was the code word|Say the code word/.test(body) ? 'TANGO' : 'OK';
    const part = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`${part({ role: 'assistant', content }, null)}${part({}, 'stop')}data: [DONE]\n\n`);
  });
});
await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
mkdirSync(join(scratch, 'opencode', 'config', 'opencode'), { recursive: true });
writeFileSync(join(scratch, 'opencode', 'config', 'opencode', 'opencode.json'), JSON.stringify({
  provider: { standin: { npm: '@ai-sdk/openai-compatible', name: 'Stand-in', options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'none' }, models: { echo: { name: 'Echo' } } } }
}));
const base = loginEnvironment();
const environments: Record<string, () => Promise<NodeJS.ProcessEnv>> = {
  antigravity: base,
  deepseek: async () => ({ ...(await base()), DSH_HOME: dshHome }),
  opencode: async () => ({ ...(await base()), ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map(kind => [`XDG_${kind}_HOME`, join(scratch, 'opencode', kind.toLowerCase())])) })
};
const drivers: Record<string, AcpDriver> = {};
/// The same agents without a folder of their own, so they list the sessions made in it too.
const lists: Record<string, AcpDriver> = {};

await runE2E('delete', {
  start: async ({ root, project, token, log }) => {
    for (const agent of AGENTS) {
      const environment = environments[agent]!;
      const config = await (agent === 'antigravity' ? antigravityAgent(environment, { dataDirectory: root, log }) : agent === 'deepseek' ? deepSeekAgent(environment) : openCodeAgent(environment));
      assert.ok(config, `这台主机没有 ${agent}`);
      drivers[agent] = new AcpDriver(config, { environment, hostVersion: hostVersion(), dataDirectory: root, log });
      lists[agent] = new AcpDriver(config, { environment, hostVersion: hostVersion(), log });
    }
    return startHost({ config: e2eConfig(root, project, token), log, agents: Object.values(drivers), extensions: [handoff()] });
  },
  steps: async ({ host, client, project, root, logs }) => {
    const sessions = (conversationId: string) => [...new Set(host.store.conversationThreads(conversationId).flatMap(thread => thread.nativeId ?? []))];
    for (const agent of AGENTS) {
      const listed = async (cwd: string) => {
        await lists[agent]!.stop();
        return (await lists[agent]!.listSessions({ cwd, limit: 100 })).map(session => session.nativeId);
      };
      const remove = async (id: string) => {
        const began = Date.now();
        await client.call('conversation.delete', { id });
        return Date.now() - began;
      };
      const settings = { agent, model: MODELS[agent] ?? null, permissionMode: 'bypassPermissions' };
      step(`${agent}：一个对话和从它分出的对话`);
      const first = await turn(client, { text: 'Remember the code word TANGO. Reply with just OK.', create: { ...settings, kind: 'project', cwd: project } }, { timeoutMs: 300_000 });
      const branch = String((await client.call('conversation.fork', { id: first.conversationId, throughTurnId: first.turnId })).id);
      const told = await turn(client, { conversationId: branch, text: 'What was the code word? Reply with just the word.' }, { timeoutMs: 300_000 });
      assert.match(told.answer, /TANGO/);
      const [original, forked] = [sessions(first.conversationId), sessions(branch)];
      console.log(`  会话 ${original.join('、')}；分出的 ${forked.join('、')}`);
      assert.ok(original.length && forked.length && !original.some(id => forked.includes(id)));
      const before = await listed(project);
      for (const id of [...original, ...forked]) assert.ok(before.includes(id), `删之前列得出 ${id}`);

      step('删除第一个：它的会话没了，分出的还在、还能接着问');
      console.log(`  用时 ${await remove(first.conversationId)} 毫秒`);
      const between = await listed(project);
      for (const id of original) assert.ok(!between.includes(id), `${id} 还在`);
      for (const id of forked) assert.ok(between.includes(id), `${id} 不该删`);
      assert.match((await turn(client, { conversationId: branch, text: 'Say the code word once more, just the word.' }, { timeoutMs: 300_000 })).answer, /TANGO/);

      step('删除分出的：都没了');
      console.log(`  用时 ${await remove(branch)} 毫秒`);
      const after = await listed(project);
      for (const id of [...original, ...forked, ...sessions(branch)]) assert.ok(!after.includes(id), `${id} 还在`);

      step('起标题用的会话也没留下');
      await drivers[agent]!.generate({ prompt: 'Reply with just OK.', model: MODELS[agent] ?? null });
      assert.deepEqual(await listed(join(root, 'acp', `${agent}-models`)), []);
      if (agent === 'deepseek') {
        const kept = join(dshHome, 'storages', 'session_projcache', 'sessions');
        assert.deepEqual(existsSync(kept) ? readdirSync(kept).filter(name => statSync(join(kept, name)).size) : [], [], '标题缓存也没了');
      }
      const failed = logs.filter(line => /session\.delete\.(failed|skipped)|acp\.discard\.failed/.test(line));
      assert.deepEqual(failed, []);
    }
  },
  cleanup: async () => {
    for (const driver of Object.values(lists)) await driver.stop();
    model.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
