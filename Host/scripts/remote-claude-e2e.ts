// End-to-end check of Claude Code on another machine, with the real Claude Code, Codex and Pi in
// made-up conversations: two Hosts on this Mac stand for the machine with Claude Code and the one
// without, enrolled as one owner's machines. The second's project is only touched through its own
// tools. The connection between them goes through a proxy here that can cut it, the only route the
// second knows to the first. Temporary data, cheap models, a few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/remote-claude-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as tcpConnect, createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { assistantTexts, completes, e2eConfig, ended, pendingRequest, runE2E, secretTool, step } from './e2e-client.ts';
import { ownerKey, signedBy } from '../test/helpers.ts';

const MODEL = process.env.E2E_MODEL ?? 'haiku';
const PI_MODEL = process.env.E2E_PI_MODEL ?? 'XAPI/deepseek-v4.1-flash';
const SETTINGS: Record<string, Record<string, unknown>> = {
  'claude-code': { agent: 'claude-code', model: MODEL, effort: null, permissionMode: 'bypassPermissions' },
  codex: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low', permissionMode: 'full-access' },
  pi: { agent: 'pi', model: PI_MODEL, effort: null, permissionMode: 'default' }
};
const tool = secretTool();
let withClaude: Host | null = null;
let proxy: Server | null = null;
const open = new Set<Socket>();

await runE2E('remote', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const claude = new ClaudeDriver({ executablePath: null, dataDirectory: join(root, 'a'), environment, log });
    const runs = withClaude = await startHost({ config: e2eConfig(join(root, 'a'), project, token, { hostName: 'e2e-mac' }), log, agents: [claude], remote: { runs: [claude] } });
    const tunnel = proxy = createServer(socket => {
      const far = tcpConnect(runs.port, '127.0.0.1');
      open.add(socket);
      socket.pipe(far).pipe(socket);
      const end = () => { socket.destroy(); far.destroy(); open.delete(socket); };
      socket.on('error', end).on('close', end);
      far.on('error', end).on('close', end);
    });
    await new Promise<void>(resolve => tunnel.listen(0, '127.0.0.1', resolve));
    const proxyPort = (tunnel.address() as { port: number }).port;
    const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log });
    const uses = await startHost({
      config: e2eConfig(join(root, 'b'), project, token, { hostName: 'test-machine' }), log, remote: { uses: [driver] },
      agents: [driver, new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }), new PiDriver({ executablePath: null, environment, log })],
      extensions: [handoff(), tool.extension]
    });
    const owner = ownerKey();
    const time = new Date().toISOString();
    for (const [host, other, routes] of [[runs, uses, []], [uses, runs, [`ws://127.0.0.1:${proxyPort}`]]] as const) {
      const state = host.machines.state();
      host.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: time }),
        [{ hostId: other.info.id, name: other.info.name, routes, updatedAt: time }]);
    }
    return uses;
  },
  steps: async ({ host, client, project, logs }) => {
    const conversations: string[] = [];

    const send = async (conversationId: string | null, text: string, settings?: Record<string, unknown>): Promise<{ conversationId: string; turnId: string }> => {
      if (conversationId && settings) await client.call('conversation.update', { id: conversationId, ...settings });
      const sent = await client.call('message.send', {
        requestId: randomUUID(), text, ...(conversationId ? { conversationId } : { create: { ...settings, kind: 'project', cwd: project } })
      });
      if (!conversationId) {
        conversations.push(sent.conversationId);
        await client.call('conversation.watch', { id: sent.conversationId });
      }
      return { conversationId: sent.conversationId, turnId: sent.turnId };
    };

    const say = async (conversationId: string | null, text: string, label: string, agent = 'claude-code', settings = SETTINGS[agent]): Promise<{ conversationId: string; turnId: string; answer: string }> => {
      const sent = await send(conversationId, text, settings);
      await completes(client, sent.turnId, label, { timeoutMs: 300_000 });
      const answer = assistantTexts(client, sent.turnId).join('\n');
      if (!answer) {
        console.log(`  ${label} 没有回答；条目：`);
        for (const item of host.store.recentItems(sent.conversationId, 200).filter(entry => entry.turnId === sent.turnId)) console.log(`    ${item.kind} ${item.status} ${JSON.stringify(item.data).slice(0, 300)}`);
      }
      console.log(`  ${label}：${answer.replaceAll('\n', ' ').slice(0, 170)}`);
      return { ...sent, answer };
    };

    const kinds = (turnId: string, kind: string) => host.store.turnItems(turnId, kind);

    try {
      step('另一台主机上的 Claude Code 在这台主机的文件上工作');
      const agents = (await client.call('agents.list')).agents as { id: string; available: boolean; reason: string; models: unknown[]; version: string }[];
      const claude = agents.find(agent => agent.id === 'claude-code')!;
      assert.ok(claude.available, claude.reason);
      assert.ok(claude.models.length > 0);
      console.log(`  Claude Code ${claude.version}，${claude.models.length} 个模型`);
      writeFileSync(join(project, 'CLAUDE.md'), 'The project code word is WALNUT.\n');
      const first = await say(null, 'Use the Write tool to create notes.txt in the working directory containing exactly HELLO-REMOTE. Then run `pwd` and `uname -s`, and tell me both outputs and the project code word.', '第一轮');
      const id = first.conversationId;
      assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8').trim(), 'HELLO-REMOTE');
      assert.ok(first.answer.includes(project.replace(/^\/private/, '')) || first.answer.includes(project), '工作目录是这台主机的项目');
      assert.match(first.answer, /WALNUT/, '项目的 CLAUDE.md 要带上');
      assert.ok(kinds(first.turnId, 'command').length > 0, '命令显示成命令');
      assert.ok(kinds(first.turnId, 'file_change').length > 0, '写文件显示成文件改动');

      step('读取、搜索和修改都在这台主机');
      writeFileSync(join(project, 'data.txt'), 'alpha\nNEEDLE-41\nomega\n');
      const edit = await say(id, 'Use Grep to find NEEDLE in this project, Read that file, and use Edit to change alpha to beta. Then use Glob to count *.txt files. Tell me the number after NEEDLE- and the count.', '修改');
      assert.match(edit.answer, /41/);
      assert.equal(readFileSync(join(project, 'data.txt'), 'utf8'), 'beta\nNEEDLE-41\nomega\n');
      assert.ok(kinds(edit.turnId, 'search').length > 0, '读取和搜索显示成搜索');

      step('shell 的目录保留，主机的 MCP 工具能用');
      const shell = await say(id, 'Run `mkdir -p sub && cd sub` with Bash, then in a separate Bash call run `pwd`. Then call the orb_secret tool of the orzen MCP server. Tell me the pwd output and the secret.', '工具');
      assert.match(shell.answer, /sub/);
      assert.ok(shell.answer.includes(tool.secret), '主机的 MCP 工具经转发可用');

      step('权限：逐项确认时在这台主机的对话里问');
      const asking = await send(id, 'Run `touch asked.txt` with Bash, then reply done.', { ...SETTINGS['claude-code'], permissionMode: 'default' });
      const request = await client.until(() => pendingRequest(client, 'permission'), '权限请求', 120_000);
      assert.equal(request.data.action, 'command');
      await client.call('request.respond', { itemId: request.id, answer: { decision: 'allow' } });
      await ended(client, asking.turnId, '确认后这一轮', { timeoutMs: 200_000 });
      assert.ok(existsSync(join(project, 'asked.txt')) || existsSync(join(project, 'sub', 'asked.txt')));
      const reading = await say(id, 'Read notes.txt and tell me its content.', '逐项确认时读取不问', 'claude-code', { ...SETTINGS['claude-code'], permissionMode: 'default' });
      assert.match(reading.answer, /HELLO-REMOTE/);
      const planned = await say(id, 'Read data.txt and propose in one sentence what to change. Do not change anything.', '先出计划时只读', 'claude-code', { ...SETTINGS['claude-code'], permissionMode: 'plan' });
      assert.ok(planned.answer.length > 0);

      step('断开连接：这一轮接着做，连回来后结果都到');
      const long = await send(id, 'Run `sleep 12; echo AFTER-CUT` with Bash, then tell me its output.', SETTINGS['claude-code']);
      await client.until(() => kinds(long.turnId, 'command').length > 0, '命令开始', 120_000);
      for (const socket of open) socket.destroy();
      console.log('  已切断连接');
      await completes(client, long.turnId, '断开后这一轮', { timeoutMs: 300_000 });
      assert.match(assistantTexts(client, long.turnId).join(' '), /AFTER-CUT/);
      console.log(`  ${assistantTexts(client, long.turnId).join(' ').slice(0, 120)}`);

      step('和 Codex、Pi 来回切换');
      const toPi = await say(id, 'What is in notes.txt, and what number followed NEEDLE-? Then run `echo FROM-PI` with bash and remember the codeword APRICOT. Tell me.', 'Pi 接手', 'pi');
      assert.match(toPi.answer, /HELLO-REMOTE/);
      assert.match(toPi.answer, /41/);
      const toCodex = await say(id, 'Which codeword did I just give? Reply with it.', 'Codex 接手', 'codex');
      assert.match(toCodex.answer, /APRICOT/);
      const back = await say(id, 'List the codeword from this conversation. Then Read data.txt and tell me its first line.', 'Claude 切回');
      assert.match(back.answer, /APRICOT/);
      assert.match(back.answer, /beta/);

      step('压缩后切走：摘要在另一台主机上读得到');
      await say(id, 'Decision: we chose SQLITE because deployment is simple. Reply ok.', '记下决定');
      const compact = await send(id, '/compact');
      await completes(client, compact.turnId, '压缩', { timeoutMs: 300_000 });
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: 30 } });
      const summary = await say(id, 'Which database did we choose and why? One sentence.', 'Pi 读摘要', 'pi');
      assert.match(summary.answer, /sqlite/i);
      assert.equal(host.store.turnItems(summary.turnId, 'x.handoff.context')[0]?.data.summary, 'claude-code');
      await client.call('extensions.configure', { name: 'handoff', values: { replayTokens: null } });

      step('回退：Claude Code 的记录在另一台主机上分支');
      const start = await say(null, 'Remember the codeword KEPT. Reply ok.', '第一轮');
      const dropped = await say(start.conversationId, 'Remember the codeword DROPPED. Reply ok.', '第二轮');
      await client.call('conversation.rewind', { id: start.conversationId, turnId: dropped.turnId });
      const rewound = await say(start.conversationId, 'List every codeword so far. Reply with them only.', '回退后');
      assert.match(rewound.answer, /KEPT/);
      assert.doesNotMatch(rewound.answer, /DROPPED/);
      const nativeId = host.store.thread(host.store.turn(rewound.turnId)!.threadId!)!.nativeId!;
      const record = anyRecord(nativeId);
      assert.ok(record?.includes('remote-workspaces') || record?.includes('remote-workspaces'.replaceAll(/[^a-zA-Z0-9]/g, '-')), '记录在运行 Claude Code 的主机上');

      step('删除对话：另一台主机上的记录一起删除');
      await client.call('conversation.delete', { id: start.conversationId });
      conversations.splice(conversations.indexOf(start.conversationId), 1);
      assert.equal(anyRecord(nativeId), null);

      const failed = logs.filter(line => /history\.failed|summary\.failed|remote\.close\.failed/.test(line));
      assert.deepEqual(failed, []);
    } finally {
      for (const conversation of conversations) await client.call('conversation.delete', { id: conversation }).catch(() => undefined);
    }
  },
  cleanup: async () => {
    await withClaude?.close();
    proxy?.close();
    for (const socket of open) socket.destroy();
    for (const folder of readdirSync(join(homedir(), '.claude', 'projects'))) {
      if (folder.includes('orzen-remote-e2e-')) rmSync(join(homedir(), '.claude', 'projects', folder), { recursive: true, force: true });
    }
  }
});
process.exit();

/// Claude Code's record of a session in whichever project it is, those run for another machine too.
function anyRecord(nativeId: string): string | null {
  const projects = join(homedir(), '.claude', 'projects');
  const folder = readdirSync(projects).find(name => existsSync(join(projects, name, `${nativeId}.jsonl`)));
  return folder ? join(projects, folder, `${nativeId}.jsonl`) : null;
}
