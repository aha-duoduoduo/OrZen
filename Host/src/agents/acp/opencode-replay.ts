import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HistoryEntry } from '../../contracts/agents.ts';
import { apiName, failedOutput, objectInput } from '../replay.ts';
import { parseObject } from '../jsonl.ts';

type Run = (args: string[]) => Promise<string>;
type ModelRef = { id: string; providerID: string; variant?: string };
type Exported = { info: Record<string, any>; messages: Record<string, any>[] };

const NO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

/// Writes history into an OpenCode session with its own `session export` and `session import`
/// (2.6.4, 2026-12-21): what the session had, then the history as user messages, replies and tool
/// calls, imported as a new session in the working directory, since an import cannot add to one
/// that exists. The old one stays as it was, with its subsessions, a reply it may be running and
/// what can be undone in it: deleting it would take those too. Every message takes a new id, in
/// OpenCode's form, rising in the order they stand. Gives the new session's id once it reads back
/// as written.
export async function appendToOpenCode(run: Run, nativeId: string | null, cwd: string, model: string | null, entries: HistoryEntry[]): Promise<string> {
  const existing = nativeId ? exported(await run(['session', 'export', nativeId])) : null;
  const ref = existing?.info.model as ModelRef | undefined ?? modelRef(model);
  if (!ref) throw new Error('不知道 OpenCode 会话用的模型');
  const now = Date.now();
  let at = now;
  const time = () => at++;
  const written: Record<string, any>[] = [];
  const reply = (content: unknown[], finish: 'stop' | 'tool-calls') => {
    const created = time();
    written.push({ time: { created, completed: created }, type: 'assistant', agent: 'build', model: ref, content, finish, cost: 0, tokens: NO_TOKENS });
  };
  for (const entry of entries) {
    if (entry.type === 'user') written.push({ time: { created: time() }, text: entry.text, files: [], type: 'user' });
    else if (entry.type === 'assistant') reply([{ type: 'text', text: entry.text }], 'stop');
    else {
      const created = at;
      const input = objectInput(entry.input);
      const state = entry.failed
        ? { status: 'error', input, error: { type: 'tool.execution', message: failedOutput(entry.output, true) } }
        : { status: 'completed', input, content: [{ type: 'text', text: failedOutput(entry.output, false) }], metadata: {} };
      reply([{
        type: 'tool', id: `call_${apiName(entry.id)}`, name: entry.kind === 'command' ? 'shell' : apiName(entry.name), executed: false,
        state, time: { created, ran: created, completed: created }
      }], 'tool-calls');
    }
  }
  written.push({ time: { created: time() }, type: 'idle', outcome: 'succeeded' });
  const messages = [...existing?.messages ?? [], ...written];
  const id = identifier('ses', true, now);
  const session = {
    info: existing
      ? { ...existing.info, id, time: { ...existing.info.time, updated: at } }
      : { id, projectID: 'global', model: ref, cost: 0, tokens: NO_TOKENS, outcome: 'succeeded', time: { created: now, updated: at }, title: '', location: { directory: cwd } },
    messages: messages.map((message, index) => ({ ...message, id: identifier('msg', false, now, index) }))
  };
  const folder = await mkdtemp(join(tmpdir(), 'orzen-opencode-'));
  try {
    const file = join(folder, 'session.json');
    await writeFile(file, JSON.stringify(session));
    await run(['session', 'import', '--directory', cwd, file]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const back = exported(await run(['session', 'export', id]));
  const sent = session.messages.map(message => message.id).join();
  if (back.info.id !== id || back.messages.map(message => message.id).join() !== sent) throw new Error('OpenCode 读回的会话与写入的不同');
  return id;
}

function exported(text: string): Exported {
  const value = parseObject(text);
  if (!value || typeof value.info !== 'object' || !Array.isArray(value.messages)) throw new Error('OpenCode 导出的会话格式变了');
  return value as Exported;
}

/// `provider/model` as OpenCode names a model in ACP.
function modelRef(model: string | null): ModelRef | null {
  const at = model?.indexOf('/') ?? -1;
  return model && at > 0 ? { providerID: model.slice(0, at), id: model.slice(at + 1) } : null;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/// An id as OpenCode makes them: the time in milliseconds times 4096 plus a count, its low 48
/// bits in hex, inverted for sessions so the newest sorts first, then 14 random characters.
export function identifier(prefix: 'ses' | 'msg', descending: boolean, at: number, count = 0): string {
  let value = BigInt(at) * 0x1000n + BigInt(count);
  if (descending) value = ~value;
  const random = [...randomBytes(14)].map(byte => BASE62[byte % 62]).join('');
  return `${prefix}_${(value & 0xffffffffffffn).toString(16).padStart(12, '0')}${random}`;
}
