import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { Host } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Extension, Log } from '../src/contracts/extensions.ts';
import type { Turn } from '../src/contracts/records.ts';
import { connect as connectHost, testConfig, upload } from '../test/helpers.ts';

export { upload };

export type Message = Record<string, any>;

/// A Host configuration on a free port with its data in `root`, as the unit tests use, working in
/// `project` by default.
export function e2eConfig(root: string, project: string, token: string, overrides: Partial<Config> = {}): Config {
  return { ...testConfig(root), token, hostName: 'e2e', defaultDirectory: project, ...overrides };
}

/// An extension with one MCP tool that returns a secret only the Host knows, so an answer that
/// contains it proves the agent called the tool through the Host's MCP server.
export function secretTool(): { extension: Extension; secret: string; calls: string[] } {
  const secret = `orb-${randomBytes(4).toString('hex')}`;
  const calls: string[] = [];
  return {
    secret,
    calls,
    extension: {
      name: 'e2e',
      setup(host) {
        host.tool({
          name: 'orb_secret',
          description: 'Returns the secret word of this conversation.',
          inputSchema: { type: 'object', properties: {} },
          async call(_args, context) {
            calls.push(context.conversationId);
            return secret;
          }
        });
      }
    }
  };
}

/// The unit tests' protocol client, said hello as `e2e`, with a wait as long as real agents take.
export async function connect(port: number, token: string) {
  const client = await connectHost(port, token);
  const until = async <T>(check: () => T | undefined | null | false, label: string, timeoutMs = 180_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  await client.call('hello', { client: 'e2e' });
  return { ...client, until };
}

export type Client = Awaited<ReturnType<typeof connect>>;

export interface E2E {
  /// The Host's data folder, with a space in its name as the default one on macOS has.
  root: string;
  /// A project folder of the run's own, its real path.
  project: string;
  token: string;
  /// The Host's log, one JSON line each.
  logs: string[];
  log: Log;
  host: Host;
  client: Client;
  /// The Host stopped and started again on the same data, and a client connected to it.
  restart(): Promise<{ host: Host; client: Client }>;
}

/// Runs an end-to-end script against a Host of its own, on a free port with its data and a project
/// in temporary folders, so the Host in use is not touched; they go at the end, after `cleanup`
/// has taken away what the run left elsewhere. `start` starts the Host, again for each restart. A
/// failure prints the Host's last log lines and sets the exit code; returns whether all passed.
export async function runE2E(name: string, { start, steps, cleanup }: {
  start: (run: Pick<E2E, 'root' | 'project' | 'token' | 'log'>) => Promise<Host>;
  steps: (e2e: E2E) => Promise<void>;
  cleanup?: (e2e: E2E) => unknown;
}): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), `orzen ${name} e2e `));
  const project = realpathSync(mkdtempSync(join(tmpdir(), `orzen-${name}-project-`)));
  const token = randomBytes(16).toString('hex');
  const logs: string[] = [];
  const log: Log = (event, details = {}) => logs.push(JSON.stringify({ event, ...details }));
  const run = { root, project, token, log };
  const e2e = { ...run, logs } as E2E;
  e2e.restart = async () => {
    e2e.client.socket.close();
    await e2e.host.close();
    e2e.host = await start(run);
    e2e.client = await connect(e2e.host.port, token);
    return { host: e2e.host, client: e2e.client };
  };
  try {
    e2e.host = await start(run);
    e2e.client = await connect(e2e.host.port, token);
    await steps(e2e);
    console.log('\n✓ 全部通过');
    return true;
  } catch (error) {
    console.error('\n✗', error instanceof Error ? error.message : error);
    console.error(logs.slice(-40).join('\n'));
    process.exitCode = 1;
    return false;
  } finally {
    e2e.client?.socket.close();
    await e2e.host?.close();
    await cleanup?.(e2e);
    rmSync(root, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
}

/// Waits until the turn ends. With `allowed`, each permission request is allowed as it comes and
/// added to it.
export async function ended(client: Client, turnId: string, label: string, { allowed, timeoutMs }: { allowed?: Set<string>; timeoutMs?: number } = {}): Promise<void> {
  await client.until(() => {
    const request = allowed && pendingRequest(client, 'permission');
    if (request && !allowed.has(request.id)) {
      allowed.add(request.id);
      console.log(`  允许：${request.data.tool}（${request.data.action}）${JSON.stringify(request.data.input).slice(0, 120)}`);
      void client.call('request.respond', { itemId: request.id, answer: { decision: 'allow' } }).catch(() => undefined);
    }
    return finished(turnStatus(client, turnId));
  }, label, timeoutMs);
}

/// Waits until the turn ends, which it must as completed.
export async function completes(client: Client, turnId: string, label: string, options: { allowed?: Set<string>; timeoutMs?: number } = {}): Promise<void> {
  await ended(client, turnId, label, options);
  assert.equal(turnStatus(client, turnId), 'completed', `${label}：${turnOutcome(client, turnId)}`);
}

/// Sends a message, in its conversation or creating one, and waits until its turn has completed:
/// the turn and what was answered.
export async function turn(client: Client, params: { conversationId?: string; create?: Message; text: string; [key: string]: unknown }, { label = params.text.slice(0, 40), ...options }: {
  label?: string; allowed?: Set<string>; timeoutMs?: number;
} = {}): Promise<{ conversationId: string; turnId: string; answer: string }> {
  const sent = await client.call('message.send', { requestId: randomUUID(), ...params });
  await client.call('conversation.watch', { id: sent.conversationId });
  await completes(client, sent.turnId, label, options);
  return { conversationId: sent.conversationId, turnId: sent.turnId, answer: assistantTexts(client, sent.turnId).join('\n') };
}

// Steps that every agent's own script takes.

/// The agent calls the secret tool through the Host's MCP server and answers with what it returned.
export async function callsHostTool(client: Client, conversationId: string, tool: ReturnType<typeof secretTool>, allowed?: Set<string>): Promise<void> {
  step('通过 Host 的 MCP 服务调用扩展的工具');
  const called = await turn(client, { conversationId, text: 'Call the orb_secret tool from the orzen MCP server, then reply with only the word it returned.' }, { label: '调用工具这一轮结束', allowed });
  assert.deepEqual(tool.calls, [conversationId]);
  assert.match(called.answer, new RegExp(tool.secret));
  console.log(`  工具被调用，回答：${assistantTexts(client, called.turnId).at(-1)}`);
}

/// A message sent while a turn writes joins it, and the turn ends with what it asked for.
export async function steersTurn(client: Client, conversationId: string, { text, steer, allowed }: { text: string; steer: string; allowed?: Set<string> }): Promise<void> {
  step('运行中插话');
  const long = await client.call('message.send', { requestId: randomUUID(), conversationId, text });
  await client.until(() => streamingStarted(client, long.turnId) || pendingRequest(client, 'permission'), '这一轮开始运行');
  const steered = await client.call('message.send', { requestId: randomUUID(), conversationId, delivery: 'steer', text: steer });
  assert.equal(steered.delivery, 'steered');
  await completes(client, long.turnId, '插话这一轮结束', { allowed });
  assert.match(assistantTexts(client, long.turnId).join(' '), /STEERED/);
  console.log(`  这一轮正常完成，最后的回答：${assistantTexts(client, long.turnId).at(-1)?.slice(0, 80)}`);
}

/// A turn stopped while it writes ends as interrupted; its ID.
export async function stopsTurn(client: Client, conversationId: string, text: string): Promise<string> {
  step('停止正在运行的一轮');
  const stopped = await client.call('message.send', { requestId: randomUUID(), conversationId, text });
  await client.until(() => streamingStarted(client, stopped.turnId), '故事开始输出');
  await client.call('turn.interrupt', { conversationId });
  await client.until(() => turnStatus(client, stopped.turnId) === 'interrupted', '这一轮被停止');
  console.log('  已停止');
  return stopped.turnId;
}

/// The agent still knows its session: the first file it wrote, hello.txt.
export async function recallsFile(client: Client, conversationId: string, allowed?: Set<string>): Promise<string> {
  const recalled = await turn(client, {
    conversationId, text: 'What is the name of the first file you created in this conversation? Reply with only the file name.'
  }, { label: '续接的一轮结束', allowed });
  assert.match(recalled.answer, /hello\.txt/);
  console.log(`  回答：${assistantTexts(client, recalled.turnId).at(-1)}`);
  return recalled.turnId;
}

export const changed = (client: Client, key: 'turns' | 'items') =>
  client.pushed.filter(message => message.type === 'changes').flatMap(message => message[key] as Message[]);

const latest = (client: Client, key: 'turns' | 'items') => {
  const rows = new Map<string, Message>();
  for (const row of changed(client, key)) rows.set(row.id, row);
  return [...rows.values()];
};

/// An item as last reported.
export const itemNow = (client: Client, itemId: string) => latest(client, 'items').find(item => item.id === itemId);

/// The turn's items of one kind, as last reported.
export const itemsOf = (client: Client, turnId: string, kind: string) =>
  latest(client, 'items').filter(item => item.turnId === turnId && item.kind === kind);

export const turnStatus = (client: Client, turnId: string) =>
  latest(client, 'turns').find(turn => turn.id === turnId)?.status as string | undefined;

export const finished = (status: string | undefined) => ['completed', 'failed', 'interrupted'].includes(status ?? '');

/// The turn's status with its failure, for assertion messages.
export function turnOutcome(client: Client, turnId: string): string {
  const turn = latest(client, 'turns').find(row => row.id === turnId);
  return `${turn?.status ?? '未知'}${turn?.failure ? `：${turn.failure.class} ${turn.failure.message}` : ''}`;
}

/// A request item whose latest known state is still pending.
export function pendingRequest(client: Client, request: string): Message | undefined {
  return latest(client, 'items').find(item => item.kind === 'request' && item.data.request === request && item.status === 'pending');
}

export function assistantTexts(client: Client, turnId: string): string[] {
  return latest(client, 'items').filter(item => item.turnId === turnId && item.kind === 'assistant' && item.status === 'completed')
    .map(item => String(item.data.text));
}

export const itemKinds = (client: Client, turnId: string) =>
  [...new Set(latest(client, 'items').filter(item => item.turnId === turnId).map(item => item.kind as string))];

export const streamingStarted = (client: Client, turnId: string) => client.pushed.some(message => message.type === 'delta'
  && changed(client, 'items').some(item => item.id === message.itemId && item.turnId === turnId));

/// What the Host recorded about a finished turn, on one line.
export function describeTurn(turn: Turn | null): string {
  if (!turn) return '没有记录';
  const usage = (turn.usage ?? []).map(entry =>
    `${entry.model}：输入 ${entry.inputTokens}，缓存读 ${entry.cacheReadTokens}，输出 ${entry.outputTokens}${entry.requests ? `，${entry.requests} 次请求` : ''}${entry.costUSD ? `，$${entry.costUSD.toFixed(4)}` : ''}`);
  return `Agent ${turn.agent} ${turn.agentVersion ?? '?'}，模型 ${turn.model ?? '?'}，原生编号 ${turn.nativeTurnId ?? '无'}，首个输出 ${
    turn.firstOutputAt && turn.startedAt ? `${Date.parse(turn.firstOutputAt) - Date.parse(turn.startedAt)} 毫秒` : '无'}；用量 ${usage.join('；') || '无'}`;
}

/// A 64-pixel red square, as a PNG.
export function redSquare(): Buffer {
  const crc = (bytes: Buffer) => {
    let value = ~0;
    for (const byte of bytes) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
    }
    return ~value >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(64, 0);
  header.writeUInt32BE(64, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from([220, 30, 30]))])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

export function step(name: string): void {
  console.log(`\n▶ ${name}`);
}
