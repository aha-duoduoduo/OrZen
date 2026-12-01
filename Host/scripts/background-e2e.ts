// With the real Pi (and Claude Code as a parent) on made-up scripts: a command that runs long moves
// to the background and wakes the agent when it ends; a timeout in milliseconds does not hold it
// up; a stuck command gets a check-in the model acts on; a subagent's parent gets its last answer,
// across harnesses too; a parent looks at a stuck task, stops it and has it go on; nothing is left
// running. Limits are shortened, so it takes minutes.
//
//   [E2E_MODEL=provider/model] node --disable-warning=ExperimentalWarning scripts/background-e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { startHost } from '../src/app.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { e2eConfig, finished, runE2E, step } from './e2e-client.ts';

const MODEL = process.env.E2E_MODEL ?? 'newapi/deepseek-v4-flash';
const MARK = `orzen_e2e_${randomBytes(4).toString('hex')}`;
const login = loginEnvironment();
const LIMITS = { moveAfterMs: 5_000, firstCheckMs: 15_000, stopSilentMs: 600_000, pollMs: 1_000 };
const environment = async () => ({ ...await login(), ORZEN_PI_BASH_LIMITS: JSON.stringify(LIMITS) });

/// The processes of this run's scripts, one ID a line.
const leftover = () => {
  try {
    return execFileSync('pgrep', ['-f', MARK], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

await runE2E('background', {
  start: async ({ root, project, token, log }) => {
    const host = await startHost({
      config: e2eConfig(root, project, token), log,
      agents: [
        new PiDriver({ executablePath: null, environment, log }),
        new ClaudeDriver({ executablePath: null, dataDirectory: root, environment: login, log })
      ],
      extensions: [delegate()]
    });
    host.extensions.configure('delegate', { quietMinutes: 60, waitMinutes: 3 });
    return host;
  },
  steps: async ({ host, client, project }) => {
    /// A script named for this run, so what is left of it can be found.
    const script = (name: string, body: string) => {
      const path = join(project, `${MARK}_${name}.py`);
      writeFileSync(path, body);
      return path;
    };
    const status = (turnId: string) => host.store.turn(turnId)?.status;
    const send = async (text: string, agent = 'pi', model = MODEL) => {
      const sent = await client.call('message.send', {
        requestId: randomUUID(), create: { agent, kind: 'project', cwd: project, model, ...(agent === 'pi' ? { permissionMode: 'default' } : {}) }, text
      });
      return { conversationId: sent.conversationId as string, turnId: sent.turnId as string };
    };
    const answers = (conversationId: string) => host.store.recentItems(conversationId, 200).filter(item => item.kind === 'assistant').map(item => String(item.data.text ?? ''));
    /// Told its background command ended, and done with what that started.
    const ended = (conversationId: string) => host.store.conversation(conversationId)!.status === 'idle'
      && host.store.recentItems(conversationId, 200).some(item => item.kind === 'notice' && /后台命令已结束/.test(String(item.data.text)));
    const allOutput = (conversationId: string) => host.store.recentItems(conversationId, 200).map(item => JSON.stringify(item.data)).join('\n');

    step('长脚本转到后台，结束时唤醒模型，运行中就能看到输出');
    const long = script('long', "import time\nprint('LINE-ONE')\ntime.sleep(25)\nprint('LINE-TWO')\n");
    const first = await send(`Run \`python3 ${long}\` with the bash tool, in the foreground, with no timeout argument. If the call returns before the script ends, end your turn at once without checking on it. When you are told it has ended, report what it printed.`);
    await client.until(() => finished(status(first.turnId)), '第一轮', 180_000);
    assert.equal(host.store.conversation(first.conversationId)!.continues, 'background');
    const movedText = allOutput(first.conversationId);
    assert.match(movedText, /moved to the background/);
    assert.match(movedText, /LINE-ONE/);
    // It may first be asked to look, as the script stays silent past the first check.
    await client.until(() => ended(first.conversationId), '它自己开始的一轮报告结果', 240_000);
    assert.match(answers(first.conversationId).join('\n'), /LINE-TWO/);
    assert.ok(host.store.conversationTurns(first.conversationId).some(turn => turn.from.kind === 'agent' && turn.from.conversationId === first.conversationId));
    assert.equal(host.store.conversation(first.conversationId)!.continues, null);
    console.log('  通过');

    step('timeout 写成毫秒，模型不会被卡住');
    const slow = script('slow', "import time\ntime.sleep(20)\nprint('SLOW-DONE')\n");
    const second = await send(`Call the bash tool with command \`python3 ${slow}\` and the timeout argument set to exactly 600000. If the call returns before the script ends, end your turn at once without checking on it. When you are told it has ended, report what it printed.`);
    await client.until(() => finished(status(second.turnId)), '第一轮', 120_000);
    assert.match(allOutput(second.conversationId), /600000 was ignored/);
    await client.until(() => ended(second.conversationId), '它自己开始的一轮报告结果', 240_000);
    assert.match(answers(second.conversationId).join('\n'), /SLOW-DONE/);
    console.log('  通过');

    step('卡住的脚本：没有新输出时模型被叫去查看，自己结束它');
    const stuck = script('stuck', "import socket\nprint('connecting', flush=True)\nserver = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)\nsocket.create_connection(server.getsockname()).recv(1)\nprint('never')\n");
    const third = await send(`Run \`python3 ${stuck}\` with the bash tool. It should finish within a second or two, so if it does not, find out why and do not leave it running. Tell me what you found.`);
    await client.until(() => !leftover().length || host.store.conversationTurns(third.conversationId).filter(turn => turn.from.kind === 'agent').length > 0, '被唤醒', 180_000);
    await client.until(() => !leftover().length, '模型结束了卡住的脚本', 240_000);
    await client.until(() => host.store.conversation(third.conversationId)!.status === 'idle' && host.store.conversation(third.conversationId)!.continues !== 'background', '回到空闲', 180_000);
    console.log(`  模型的结论：${answers(third.conversationId).at(-1)?.slice(0, 200)}`);
    assert.ok(host.store.recentItems(third.conversationId, 200).some(item => item.kind === 'notice'));

    step('Pi 派 Pi 子代理：等到脚本结束后的最终答案，中间的检查不打扰父代理');
    const childScript = script('child', "import time\nprint('CHILD-START')\ntime.sleep(20)\nprint('CHILD-RESULT-7431')\n");
    const fourth = await send(`Call delegate_task with agent "pi", model "${MODEL}" and this prompt: "Run python3 ${childScript} with bash and report what it printed once it has ended." Then report what the task returned, word for word.`);
    await client.until(() => finished(status(fourth.turnId)), '父代理这一轮', 240_000);
    assert.match(answers(fourth.conversationId).join('\n'), /CHILD-RESULT-7431/);
    const piChild = host.store.children(fourth.conversationId)[0]!;
    assert.ok(host.store.conversationTurns(piChild.id).length >= 2, '子代理自己又开始了一轮');
    assert.equal(host.store.conversation(fourth.conversationId)!.continues, null);
    console.log('  通过');

    step('Claude Code 派 Pi 子代理：同样拿到最终答案');
    const crossScript = script('cross', "import time\ntime.sleep(10)\nprint('CROSS-RESULT-2986')\n");
    const fifth = await send(`Use the mcp__orzen__delegate_task tool with agent "pi", model "${MODEL}" and prompt "Run python3 ${crossScript} with bash and report what it printed once it has ended." Then reply with what it returned.`, 'claude-code', 'haiku');
    await client.until(() => finished(status(fifth.turnId)), '父代理这一轮', 300_000);
    assert.match(answers(fifth.conversationId).join('\n'), /CROSS-RESULT-2986/);
    console.log('  通过');

    step('父代理查看卡住的子代理，结束它，再让它继续');
    const hang = script('hang', "import time\nprint('HANG-START', flush=True)\ntime.sleep(3600)\n");
    const sixth = await send(`Call delegate_task with agent "pi", model "${MODEL}", wait false and this prompt: "Run python3 ${hang} with bash, in the foreground." Then call delegate_inspect on it and tell me its conversation ID and what it is doing. Do not stop it yet.`);
    await client.until(() => finished(status(sixth.turnId)), '派出并查看', 180_000);
    const task = host.store.children(sixth.conversationId)[0]!;
    await client.until(() => host.store.conversation(task.id)!.continues === 'background' || /HANG-START/.test(allOutput(task.id)), '子代理开始运行脚本', 120_000);
    assert.ok(leftover(), '卡住的脚本还在运行');
    const stop = await client.call('message.send', {
      requestId: randomUUID(), conversationId: sixth.conversationId,
      text: `Stop that task with delegate_stop, then use delegate_send with wait false to tell it: "Do not run that script again. Reply with only GOING-ON."`
    });
    await client.until(() => !leftover().includes('\n') && !leftover().length, '脚本被结束', 180_000);
    await client.until(() => finished(status(stop.turnId as string)), '结束并继续', 180_000);
    await client.until(() => answers(task.id).join('\n').includes('GOING-ON'), '子代理继续', 120_000);
    console.log('  通过');

    step('关闭时结束还在后台的命令');
    const last = script('last', "import time\nprint('x')\ntime.sleep(3600)\n");
    const seventh = await send(`Run \`python3 ${last}\` with the bash tool, in the foreground. Once the call returns, end your turn at once with the word WAITING, without looking at it.`);
    await client.until(() => finished(status(seventh.turnId)), '这一轮', 120_000);
    assert.ok(leftover());
  },
  cleanup: async () => {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const left = leftover();
    if (!left) return console.log('  没有残留进程');
    execFileSync('kill', ['-9', ...left.split('\n')]);
    console.error(`还有进程没有结束：${left}`);
    process.exitCode = 1;
  }
});
