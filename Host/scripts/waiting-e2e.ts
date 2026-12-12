// With the real Claude Code (Haiku): another conversation gives one work that leaves a command in the
// background, and hears what came of it, once, whatever comes between: a question of the user's
// answered before the command ends or while it ends, a restart that cuts the turn and the command,
// and a stop right after the restart. What Claude Code says as it goes on is in
// docs/host-updates.md. Made-up conversations, about four minutes.
//
//   node --disable-warning=ExperimentalWarning scripts/waiting-e2e.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver } from '../test/helpers.ts';
import { e2eConfig, runE2E, step } from './e2e-client.ts';

const environment = loginEnvironment();
const user = { kind: 'user' as const };
const job = (seconds: number, word: string) => `node -e "setTimeout(()=>{},${seconds * 1000})" ${word}`;
let asker = new FakeDriver();

await runE2E('waiting', {
  start: ({ root, project, token, log }) => {
    asker = new FakeDriver();
    return startHost({
      config: e2eConfig(root, project, token), log,
      agents: [new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log }), asker],
      extensions: [automation({ afterRestartMs: 500 }), relay()]
    });
  },
  steps: async e2e => {
    const store = () => e2e.host.store;
    const until = <T>(check: () => T | undefined | null | false, label: string) => e2e.client.until(check, label);
    const turns = (id: string) => store().conversationTurns(id);
    /// A conversation of Claude Code's that another gave this work to.
    const given = async (name: string, text: string) => {
      const create = (agent: string, folder: string, model?: string) => {
        const cwd = join(e2e.project, folder);
        mkdirSync(cwd);
        return { agent, kind: 'project' as const, cwd, ...(model ? { model, permissionMode: 'bypassPermissions' } : {}) };
      };
      const member = await e2e.host.service.send({ requestId: randomUUID(), from: user, create: create('claude-code', name, 'haiku'), text: 'Reply with only OK.' });
      await until(() => store().conversation(member.conversationId)?.status === 'idle', '成员准备好');
      const sender = await e2e.host.service.send({ requestId: randomUUID(), from: user, create: create('fake', `${name}-asker`), text: name });
      assert.equal((await callTool(asker.latest, 'conversation_send', { to: member.conversationId, text })).isError, false);
      asker.latest.end();
      return { member: member.conversationId, sender: sender.conversationId };
    };
    const heard = (id: string) => store().conversationItems(id).filter(item => item.kind === 'user' && (item.data.from as { kind: string }).kind === 'agent').map(item => String(item.data.text));
    const ask = async (id: string, text: string) => {
      const asked = await e2e.host.service.send({ requestId: randomUUID(), from: user, conversationId: id, text });
      await until(() => store().turn(asked.turnId)?.status === 'completed', '小问题答完');
    };
    const background = (seconds: number) => `Run this with Bash, run_in_background true: ${job(seconds, 'BGJOB')} . Then end your turn with only STARTED. When you are told that it ended or was stopped, reply with only FINISHED.`;

    step('后台工作做完之前，用户另外问了一句');
    const later = await given('later', background(25));
    await until(() => store().conversation(later.member)?.continues === 'background', '后台在运行');
    await ask(later.member, 'What is 2+2? Reply with only the number, do nothing else.');
    await until(() => heard(later.sender).some(text => /FINISHED/.test(text)), '最后的回答送到');
    assert.equal(heard(later.sender).length, 2);

    step('后台工作在另外那一句的过程中做完');
    const during = await given('during', background(15));
    await until(() => store().conversation(during.member)?.continues === 'background', '后台在运行');
    await ask(during.member, `Run this with Bash in the foreground: ${job(16, 'QJOB')} . Then reply with only the result of 2+2.`);
    await until(() => heard(during.sender).length === 2, '发起方知道后台结束了');

    const both = `First run this with Bash, run_in_background true: ${job(200, 'BGJOB')}\nThen run this with Bash in the foreground: ${job(20, 'FGJOB')}\nIf it was interrupted, run it again. When the foreground one has ended, end your turn with only FINISHED; leave the background one alone and use no other tool.`;
    const commands = (id: string) => store().conversationItems(id).filter(item => item.kind === 'command' && item.status === 'running');
    const cut = await given('cut', both);
    const stopped = await given('stopped', both);
    for (const { member } of [cut, stopped]) await until(() => commands(member).length === 2, '前台和后台的命令都在运行');

    step('重启主机：续接的一轮正常接着做；另一个续接后立刻点停止');
    await e2e.restart();
    const goesOn = (id: string) => turns(id).find(turn => turn.continuesTurn);
    await until(() => goesOn(stopped.member)?.status === 'running', '续接');
    await e2e.host.service.interrupt(stopped.member, user);
    await until(() => heard(cut.sender).some(text => /FINISHED/.test(text)), '最后的回答送到');
    assert.equal(heard(cut.sender).length, 1, heard(cut.sender).join(' | '));
    assert.equal(turns(cut.member).length, 3, '没有自己另开一轮');
    assert.deepEqual(turns(stopped.member).slice(1).map(turn => turn.status), ['failed', 'interrupted'], '停止以后没有自己接着做');
  }
});
