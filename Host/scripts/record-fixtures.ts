// Records one short real turn per agent as a test fixture: the agent writes a file after
// approval and answers. The adapters' raw traffic is traced, cut to what the mappings read, and
// saved under test/fixtures, with local paths replaced. Run it again when an agent's protocol
// changes; test/recorded.test.ts replays the fixtures.
//
//   [ORZEN_CODEX_PATH=...] [ACP_COMMAND=... ACP_ARGS=... ACP_ENV=...] [PI_MODEL=provider/model] \
//     node --disable-warning=ExperimentalWarning scripts/record-fixtures.ts claude-code codex pi acp-test
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { startHost } from '../src/app.ts';
import { hostVersion } from '../src/server/version.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import { traceWriter } from '../src/traces.ts';
import { connect, e2eConfig, ended, turnOutcome, turnStatus } from './e2e-client.ts';

const PROMPT = 'Create a file named note.txt in the current directory containing exactly the word fixture. Then reply with one short sentence.';
const FIXTURES = join(import.meta.dirname, '../test/fixtures');
const wanted = process.argv.slice(2);
const environment = loginEnvironment();
const log = () => undefined;

for (const agent of wanted.length ? wanted : ['claude-code', 'codex']) {
  const root = mkdtempSync(join(tmpdir(), 'orzen-record-'));
  const project = mkdtempSync(join(tmpdir(), 'orzen-record-project-'));
  const traces = join(root, 'traces');
  const trace = traceWriter(traces)(agent);
  const driver = driverFor(agent, trace, root);
  const token = randomBytes(8).toString('hex');
  const host = await startHost({ config: e2eConfig(root, project, token), agents: [driver], log });
  try {
    const client = await connect(host.port, token);
    const sent = await client.call('message.send', {
      requestId: randomUUID(), text: PROMPT,
      create: { agent, kind: 'project', cwd: project, ...settings(agent) }
    });
    await client.call('conversation.watch', { id: sent.conversationId });
    await ended(client, sent.turnId, `${agent} 这一轮`, { allowed: new Set() });
    if (turnStatus(client, sent.turnId) !== 'completed') throw new Error(turnOutcome(client, sent.turnId));
    client.socket.close();
  } finally {
    await host.close();
  }
  const records = readdirSync(traces).flatMap(name => readFileSync(join(traces, name), 'utf8').split('\n').filter(Boolean))
    .map(line => JSON.parse(line) as { direction: string; record: Record<string, any> })
    .filter(line => keep(agent, line.direction, line.record))
    .map(line => sanitize(JSON.stringify({ direction: line.direction, record: line.record }), project));
  const file = join(FIXTURES, `${agent === 'claude-code' ? 'claude' : ['codex', 'pi'].includes(agent) ? agent : 'acp'}-turn.jsonl`);
  writeFileSync(file, `${records.join('\n')}\n`);
  console.log(`${agent}: ${records.length} 条记录 → ${file}`);
  rmSync(root, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}

function driverFor(agent: string, trace: ReturnType<ReturnType<typeof traceWriter>>, root: string): AgentDriver {
  if (agent === 'claude-code') return new ClaudeDriver({ executablePath: null, dataDirectory: root, environment, log, trace });
  if (agent === 'codex') return new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log, trace });
  if (agent === 'pi') return new PiDriver({ executablePath: null, environment, log, trace });
  const command = process.env.ACP_COMMAND;
  if (!command) throw new Error('录制 ACP 需要 ACP_COMMAND');
  return new AcpDriver({
    id: agent, name: 'ACP', command, args: JSON.parse(process.env.ACP_ARGS ?? '[]'), env: JSON.parse(process.env.ACP_ENV ?? '{}')
  }, { environment, hostVersion: hostVersion(), log, trace });
}

function settings(agent: string): Record<string, string> {
  if (agent === 'claude-code') return { model: 'haiku', permissionMode: 'default' };
  if (agent === 'codex') return { effort: 'low', permissionMode: 'read-only' };
  if (agent === 'pi') return { model: process.env.PI_MODEL ?? 'newapi/deepseek-v4-flash', permissionMode: 'ask' };
  return process.env.ACP_MODEL ? { model: process.env.ACP_MODEL } : {};
}

/// Only what the mappings read: no start-up information about the user's setup.
function keep(agent: string, direction: string, record: Record<string, any>): boolean {
  if (agent === 'claude-code') {
    return direction === 'in' && ['stream_event', 'assistant', 'user', 'result', 'rate_limit_event'].includes(record.type);
  }
  if (agent === 'codex') {
    return direction === 'in' && /^(thread|turn|item|serverRequest)\//.test(String(record.method ?? ''));
  }
  // Pi's responses describe the user's models and endpoints, and its system message (repeated in
  // agent_end) lists the user's skills; the session's other events are what maps.
  if (agent === 'pi') {
    return direction === 'in' && !['response', 'agent_end'].includes(record.type) && record.message?.role !== 'system';
  }
  // The command list names the user's own skills and commands.
  return direction === 'in' && record.sessionUpdate?.update?.sessionUpdate !== 'available_commands_update';
}

function sanitize(line: string, project: string): string {
  return line.split(project).join('/project').split(homedir()).join('~');
}
