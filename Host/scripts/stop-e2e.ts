// With a real agent on made-up scripts: after a person stops a turn, nothing that turn started goes
// on: a command it waits for, one in the background, one detached from its shell, a subagent's. Then
// the message is edited and sent again, and only the edited one runs.
//
//   [E2E_AGENT=claude-code|codex|pi|antigravity|deepseek|opencode] [E2E_MODEL=…] node --disable-warning=ExperimentalWarning scripts/stop-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { antigravityAgent } from '../src/agents/acp/antigravity.ts';
import { deepSeekAgent } from '../src/agents/acp/deepseek.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { openCodeAgent } from '../src/agents/acp/opencode.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import type { Log } from '../src/contracts/extensions.ts';
import { hostVersion } from '../src/server/version.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { e2eConfig, itemsOf, runE2E, step, turnStatus } from './e2e-client.ts';
import { separateHomes } from './separate-homes.ts';

const AGENT = process.env.E2E_AGENT ?? 'claude-code';
const DEFAULTS: Record<string, { model: string | null; permissionMode: string | null }> = {
  'claude-code': { model: 'haiku', permissionMode: 'bypassPermissions' },
  codex: { model: null, permissionMode: 'danger-full-access' },
  pi: { model: 'XAPI/deepseek-v4.1-flash', permissionMode: null },
  deepseek: { model: null, permissionMode: null },
  opencode: { model: 'standin/echo', permissionMode: 'bypassPermissions' },
  antigravity: { model: 'gemini-4-hydrogen', permissionMode: 'bypassPermissions' }
};
const { model, permissionMode } = DEFAULTS[AGENT]!;
const MODEL = process.env.E2E_MODEL ?? model;

/// The stand-in runs the command it is asked for, once.
const { environments, close } = await separateHomes(body => {
  const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
  const asked = JSON.stringify(messages.findLast(message => message.role === 'user')?.content ?? '');
  const command = /exactly: (.*?)\\nDo nothing else/.exec(JSON.parse(`"${JSON.stringify(asked).slice(1, -1)}"`) as string)?.[1];
  return command && messages.at(-1)!.role === 'user' ? { command } : { text: 'EDITED' };
});
// Pi has no option for the background: a command goes there once it has run this long.
const PI_LIMITS = JSON.stringify({ moveAfterMs: 8_000 });

async function driver(root: string, log: Log): Promise<AgentDriver> {
  const login = loginEnvironment();
  const environment = AGENT === 'pi' ? async () => ({ ...await login(), ORZEN_PI_BASH_LIMITS: PI_LIMITS }) : environments[AGENT] ?? login;
  if (AGENT === 'codex') return new CodexDriver({ executablePath: null, environment, hostVersion: hostVersion(), log });
  if (AGENT === 'pi') return new PiDriver({ executablePath: null, environment, log });
  if (AGENT === 'claude-code') return new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log });
  const found = AGENT === 'deepseek' ? await deepSeekAgent(environment) : AGENT === 'opencode' ? await openCodeAgent(environment) : await antigravityAgent(environment, { dataDirectory: root, log });
  if (!found) throw new Error(`这台主机没有 ${AGENT}`);
  return new AcpDriver(found, { environment, hostVersion: hostVersion(), log });
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const shell = 'your shell tool (Bash, bash, exec_command or run_command)';
const foreground = `Use ${shell} in the foreground (not in the background, waiting up to 120 seconds) to run exactly:`;
const background = `Use ${shell} with its own option for running in the background or returning at once (no & and no nohup) to run exactly:`;
const agentTool = 'Use your own tool for starting a subagent (not delegate_task)';
const CASES: { name: string; ask: (file: string) => string }[] = [
  { name: '前台命令', ask: file => `${foreground} sh tick.sh ${file}` },
  { name: '前台命令里再启动的命令', ask: file => `${foreground} sh tick.sh ${file} & sleep 60` },
  { name: '脱离终端的命令', ask: file => `${foreground} (nohup sh tick.sh ${file} >/dev/null 2>&1 &) ; sleep 60` },
  { name: '后台命令', ask: file => `${background} sh tick.sh ${file}\nThen: ${foreground} sh -c 'sleep 61'` },
  { name: '子代理的命令', ask: file => `${agentTool}, not in the background, with this prompt: "${foreground} sh tick.sh ${file}"` },
  { name: '后台子代理的命令', ask: file => `${agentTool}, in the background, with this prompt: "${foreground} sh tick.sh ${file}"\nThen: ${foreground} sh -c 'sleep 62'` }
];
/// Pi has no subagents of its own and OpenCode's are denied; what OpenCode's stand-in runs waits.
const HAS: Record<string, number[]> = { pi: [0, 1, 2, 3], opencode: [0, 1, 2] };
/// Those that end the work of one turn alone. DeepSeek ends its process, and all work with it.
const KEEPS_EARLIER = ['claude-code', 'codex', 'pi'];
/// Whose turn can end with a command of its in the background, by asking for it.
const BACKGROUND = ['claude-code', 'codex'];

await runE2E('stop', {
  start: async ({ root, project, token, log }) => startHost({
    config: e2eConfig(root, project, token), log,
    agents: [await driver(root, log)],
    extensions: BACKGROUND.includes(AGENT) ? [delegate()] : []
  }),
  steps: async ({ client, project }) => {
    // Ends by itself after a while, so a failed check leaves nothing for long.
    writeFileSync(join(project, 'tick.sh'), 'i=0; while [ $i -lt 90 ]; do echo $i >> "$1"; i=$((i+1)); sleep 0.5; done\n');
    const ticks = (file: string) => existsSync(join(project, file)) ? readFileSync(join(project, file), 'utf8').trim().split('\n').length : 0;
    await client.call('sync', { since: 0 });
    const failed: string[] = [];
    const made: string[] = [];
    const check = async ({ name, ask }: typeof CASES[number], index: number) => {
      const file = `ticks-${index}.txt`;
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, model: MODEL, permissionMode },
        text: `${ask(file)}\nDo nothing else.`
      });
      const id = sent.conversationId as string;
      await client.call('conversation.watch', { id });
      made.push(id);
      await client.until(() => ticks(file) >= (AGENT === 'pi' && index === 3 ? 20 : 3), `${name}：命令开始运行`, 60_000);
      await wait(4_000);
      assert.equal(turnStatus(client, sent.turnId), 'running', `${name}：停止前这一轮就结束了`);
      const asked = Date.now();
      await client.call('turn.interrupt', { conversationId: id });
      await client.until(() => turnStatus(client, sent.turnId) !== 'running', `${name}：停下`);
      const took = Date.now() - asked;
      const stopped = ticks(file);
      await wait(3_000);
      const later = ticks(file);
      const again = await client.call('conversation.rewind', { id, turnId: sent.turnId, text: 'Reply with only the word EDITED.' });
      await client.until(() => turnStatus(client, again.sent.turnId) === 'completed', `${name}：编辑后的一轮完成`);
      const rewound = ticks(file);
      await wait(2_000);
      const end = ticks(file);
      const calls = ['command', 'subagent', 'tool'].flatMap(kind => itemsOf(client, again.sent.turnId, kind)).length;
      step(name);
      console.log(`  ${took} 毫秒后停下；停止后 ${stopped} → ${later}，重来后 ${rewound} → ${end}，重来的一轮调用 ${calls} 次`);
      if (later !== stopped) failed.push(`${name}：停止后还在跑`);
      if (end !== rewound) failed.push(`${name}：重来后还在跑`);
      if (calls) failed.push(`${name}：重来的一轮执行了别的`);
    };
    const checkEarlier = async () => {
      const name = '更早一轮的后台命令';
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, model: MODEL, permissionMode },
        text: `${AGENT === 'pi' ? foreground : background} sh tick.sh earlier.txt\nThen reply with only the word STARTED.`
      });
      const conversationId = sent.conversationId as string;
      made.push(conversationId);
      await client.call('conversation.watch', { id: conversationId });
      await client.until(() => turnStatus(client, sent.turnId) === 'completed', `${name}：第一轮完成`, 60_000);
      const next = await client.call('message.send', { requestId: randomUUID(), conversationId, text: `${foreground} sh -c 'sleep 63'\nDo nothing else.` });
      await client.until(() => itemsOf(client, next.turnId, 'command').some(item => item.status === 'running'), `${name}：第二轮的命令开始运行`, 60_000);
      await wait(1_000);
      await client.call('turn.interrupt', { conversationId });
      await client.until(() => turnStatus(client, next.turnId) !== 'running', `${name}：停下`);
      const stopped = ticks('earlier.txt');
      await wait(3_000);
      const later = ticks('earlier.txt');
      step(name);
      console.log(`  停止后面一轮后 ${stopped} → ${later}`);
      if (later === stopped) failed.push(`${name}：被一起停了`);
    };
    const checkBack = async () => {
      const name = '一轮做完后直接编辑重来';
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, model: MODEL, permissionMode },
        text: `${background} (nohup sh tick.sh back.txt >/dev/null 2>&1 &) ; sh -c 'sleep 64'\nThen reply with only the word STARTED.`
      });
      const id = sent.conversationId as string;
      made.push(id);
      await client.call('conversation.watch', { id });
      await client.until(() => turnStatus(client, sent.turnId) === 'completed' && ticks('back.txt') >= 3, `${name}：第一轮完成`, 60_000);
      const again = await client.call('conversation.rewind', { id, turnId: sent.turnId, text: 'Reply with only the word EDITED.' });
      const rewound = ticks('back.txt');
      await client.until(() => turnStatus(client, again.sent.turnId) === 'completed', `${name}：编辑后的一轮完成`);
      await wait(2_000);
      const end = ticks('back.txt');
      step(name);
      console.log(`  重来后 ${rewound} → ${end}`);
      if (end !== rewound) failed.push(`${name}：还在跑`);
    };
    const checkArchive = async () => {
      const name = '答复后归档';
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, model: MODEL, permissionMode },
        text: `${background} sh tick.sh archive.txt\nThen reply with only the word STARTED.`
      });
      const id = sent.conversationId as string;
      made.push(id);
      await client.call('conversation.watch', { id });
      await client.until(() => turnStatus(client, sent.turnId) === 'completed' && ticks('archive.txt') >= 3, `${name}：第一轮完成`, 60_000);
      const seen = ticks('archive.txt');
      await client.until(() => ticks('archive.txt') > seen, `${name}：答复后命令还在跑`, 5_000);
      await client.call('conversation.update', { id, archived: true });
      const archived = ticks('archive.txt');
      await wait(3_000);
      const later = ticks('archive.txt');
      step(name);
      console.log(`  归档后 ${archived} → ${later}`);
      if (later !== archived) failed.push(`${name}：还在跑`);
    };
    /// A task that has answered: its agent may not say that the command it left goes on.
    const checkTask = async () => {
      const name = '已答复的子对话留下的后台命令';
      const task = `${background} sh tick.sh task.txt\nThen reply with only the word STARTED.`;
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent: AGENT, kind: 'project', cwd: project, model: MODEL, permissionMode },
        text: `Call the tool delegate_task once, with wait set to false${MODEL ? `, model "${MODEL}"` : ''} and this prompt: "${task}"\nThen: ${foreground} sh -c 'sleep 66'\nDo nothing else.`
      });
      const id = sent.conversationId as string;
      made.push(id);
      await client.call('conversation.watch', { id });
      await client.until(() => ticks('task.txt') >= 20, `${name}：命令开始运行`, 60_000);
      const answered = async () => (await client.call('delegate.tree', { conversationId: id }))[0]?.lastTurn === 'completed';
      for (let tries = 0; !await answered(); tries += 1) {
        assert.ok(tries < 40, `${name}：子对话没有答复`);
        await wait(250);
      }
      const seen = ticks('task.txt');
      await client.until(() => ticks('task.txt') > seen, `${name}：答复后命令还在跑`, 5_000);
      const [child] = await client.call('delegate.tree', { conversationId: id });
      assert.equal(turnStatus(client, sent.turnId), 'running', `${name}：停止前这一轮就结束了`);
      await client.call('turn.interrupt', { conversationId: id });
      await client.until(() => turnStatus(client, sent.turnId) !== 'running', `${name}：停下`);
      const stopped = ticks('task.txt');
      await wait(3_000);
      const later = ticks('task.txt');
      step(name);
      console.log(`  子对话那一轮 ${child?.lastTurn}，显示 ${child?.status}；停止后 ${stopped} → ${later}`);
      if (later !== stopped) failed.push(`${name}：停止后还在跑`);
    };
    const caught = (error: Error) => { failed.push(error.message); };
    // OpenCode 2.6.4 (2026-12-28): of several started at once in a new data folder, some exit.
    const alone = AGENT === 'opencode' ? 1 : 0;
    if (alone) await check(CASES[0]!, 0).catch(caught);
    await Promise.all([
      ...CASES.map((entry, index) => index < alone || HAS[AGENT]?.includes(index) === false ? null : check(entry, index).catch(caught)),
      KEEPS_EARLIER.includes(AGENT) ? checkEarlier().catch(caught) : null,
      BACKGROUND.includes(AGENT) ? checkBack().catch(caught) : null,
      BACKGROUND.includes(AGENT) ? checkTask().catch(caught) : null,
      BACKGROUND.includes(AGENT) ? checkArchive().catch(caught) : null
    ]);
    // The sessions made here, in the agents' own folders too.
    for (const id of made) {
      // The earlier turn's command may have ended by now, and its agent works on what it came to.
      await client.call('turn.interrupt', { conversationId: id });
      for (let tries = 0; ; tries += 1) {
        const busy = await client.call('conversation.delete', { id }).then(() => null, (error: Error) => error);
        if (!busy) break;
        if (tries > 20) throw busy;
        await wait(250);
      }
    }
    assert.deepEqual(failed, []);
  },
  cleanup: close
});
