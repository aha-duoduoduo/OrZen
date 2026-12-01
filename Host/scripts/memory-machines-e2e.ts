// End-to-end check of one memory for a project on a machine that uses another machine's Claude
// Code, with the real Claude Code and Pi in made-up conversations: two Hosts on this Mac stand for
// the Mac and a server, enrolled as one owner's machines. The server's own Claude Code folder is a
// temporary one, so its memory is too; what Claude Code keeps on the Mac for the server's project
// is in folders named after the temporary data, removed at the end. Cheap models, a few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/memory-machines-e2e.ts
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { projectFolder } from '../src/agents/claude/session-files.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { ClaudeChoice } from '../src/agents/remote/claude-choice.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { memory } from '../src/extensions/memory/index.ts';
import { assistantTexts, completes, e2eConfig, runE2E, step } from './e2e-client.ts';
import { ownerKey, signedBy } from '../test/helpers.ts';

const SETTINGS: Record<string, Record<string, unknown>> = {
  'claude-code': { agent: 'claude-code', model: process.env.E2E_MODEL ?? 'haiku', effort: null, permissionMode: 'bypassPermissions' },
  pi: { agent: 'pi', model: process.env.E2E_PI_MODEL ?? 'XAPI/deepseek-v4.1-flash', effort: null, permissionMode: 'default' }
};
const MAC_CLAUDE = join(homedir(), '.claude');
let mac: Host | null = null;
let kept = '';
let standIn = '';

await runE2E('memory', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const claude = new ClaudeDriver({ executablePath: null, dataDirectory: join(root, 'mac'), environment, log });
    mac = await startHost({ config: e2eConfig(join(root, 'mac'), project, token, { hostName: 'e2e-mac' }), log, agents: [claude], remote: { runs: claude } });
    // What Claude Code on the Mac kept for the server's project before the memory moved there.
    const folder = join(root, 'mac', 'remote-workspaces', 'e2e-server', createHash('sha256').update(project).digest('hex').slice(0, 24));
    mkdirSync(folder, { recursive: true });
    standIn = join(projectFolder(MAC_CLAUDE, realpathSync(folder)), 'memory');
    mkdirSync(standIn, { recursive: true });
    writeFileSync(join(standIn, 'MEMORY.md'), '- [Zero](zero.md) — the old codeword is ZERO-7731\n');
    writeFileSync(join(standIn, 'zero.md'), '---\nname: zero\ndescription: the old codeword\nmetadata:\n  type: project\n---\n\nThe old codeword is ZERO-7731.\n');

    const serverHome = join(root, 'server-claude');
    const local = new ClaudeDriver({ executablePath: null, dataDirectory: join(root, 'server'), environment: async () => ({ ...await environment(), CLAUDE_CONFIG_DIR: serverHome }), log });
    kept = join(projectFolder(serverHome, project), 'memory');
    const choice = new ClaudeChoice(local, new RemoteDriver({ runner: 'e2e-mac', environment, log }), 'e2e-mac');
    const server = await startHost({
      config: e2eConfig(join(root, 'server'), project, token, { hostName: 'e2e-server' }), log, remote: { uses: choice },
      agents: [choice, new PiDriver({ executablePath: null, environment, log })], extensions: [memory()]
    });
    const owner = ownerKey();
    const time = new Date().toISOString();
    for (const [host, other, routes] of [[mac, server, []], [server, mac, [`ws://127.0.0.1:${mac.port}`]]] as const) {
      const state = host.machines.state();
      host.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: time }),
        [{ hostId: other.info.id, name: other.info.name, routes, updatedAt: time }]);
    }
    assert.ok(await server.machines.ready(mac.info.id, 20_000), '两台连上');
    return server;
  },
  steps: async ({ host, client, project }) => {
    const conversations: string[] = [];
    const say = async (agent: string, text: string, label: string) => {
      const sent = await client.call('message.send', { requestId: randomUUID(), text, create: { ...SETTINGS[agent], kind: 'project', cwd: project } });
      conversations.push(sent.conversationId);
      await client.call('conversation.watch', { id: sent.conversationId });
      await completes(client, sent.turnId, label, { timeoutMs: 300_000 });
      const answer = assistantTexts(client, sent.turnId).join('\n');
      console.log(`  ${label}：${answer.replaceAll('\n', ' ').slice(0, 170)}`);
      return answer;
    };
    const memories = () => existsSync(kept) ? readdirSync(kept).map(name => readFileSync(join(kept, name), 'utf8')).join('\n') : '';
    try {
      step('Mac 上的 Claude 替服务器干活：记忆在服务器上，Mac 上原有的合进来');
      const first = await say('claude-code', 'Save a project memory that the test codeword is KIWI-5520. Then tell me which codewords the memory had before you saved it.', 'Claude 写记忆');
      assert.match(memories(), /KIWI-5520/, 'Claude 写的记忆在服务器上');
      assert.match(memories(), /ZERO-7731/, 'Mac 上原有的合进来了');
      assert.match(first, /ZERO-7731/, 'Claude 读到了合进来的索引');
      assert.deepEqual(readdirSync(standIn), [], 'Mac 上那份交出后删掉，也没有新写的');
      assert.equal(host.store.conversations().length > 0, true);

      step('服务器上的 Pi 读到 Claude 写的，再写一条');
      const pi = await say('pi', 'What is the test codeword in this project\'s shared memory? Then save a memory there that the deploy codeword is PLUM-8841, following its format.', 'Pi 读写');
      assert.match(pi, /KIWI-5520/);
      assert.match(memories(), /PLUM-8841/);

      step('Claude 读到 Pi 写的');
      const back = await say('claude-code', 'What is the deploy codeword in this project\'s memory? Reply with it.', 'Claude 读');
      assert.match(back, /PLUM-8841/);
      assert.deepEqual(readdirSync(standIn), [], 'Mac 上仍然没有另一份');
    } finally {
      for (const conversation of conversations) await client.call('conversation.delete', { id: conversation }).catch(() => undefined);
    }
  },
  cleanup: async () => {
    await mac?.close();
    for (const folder of readdirSync(join(MAC_CLAUDE, 'projects'))) {
      if (folder.includes('orzen-memory-e2e-')) rmSync(join(MAC_CLAUDE, 'projects', folder), { recursive: true, force: true });
    }
  }
});
process.exit();
