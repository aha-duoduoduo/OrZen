import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContextLimit, HistoryEntry } from '../../contracts/agents.ts';
import { apiName, failedOutput, objectInput } from '../replay.ts';
import { findSession, sessionFolder } from './sessions.ts';
import { parseObject } from '../jsonl.ts';

/// What assistant entries name as their provider when no model of Pi's wrote them. Pi hands text and
/// tool calls from another provider on to any model, leaving out only signed reasoning.
const REPLAYED_PROVIDER = 'orzen-history';
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/// Marks the entries written here, for `forkPoint`.
const WRITTEN = 'orzenHistory';

interface SessionEnd {
  /// The entry Pi goes on from.
  leaf: string | null;
  /// The model the session was on, which the written entries must not take it off.
  model: { provider: string; modelId: string } | null;
}

/// Appends history to a session's file, or starts a file with it, before Pi opens the session: Pi
/// reads the file as it starts. Returns the session's ID.
export async function appendToSession(directory: string, nativeId: string | null, given: string, entries: HistoryEntry[]): Promise<string> {
  const sessionId = nativeId ?? randomUUID();
  const existing = nativeId ? await findSession(directory, nativeId) : null;
  if (nativeId && !existing) throw new Error('找不到这个 Pi 会话');
  // Pi names the folder for the path it runs in, symbolic links resolved.
  const cwd = await realpath(given).catch(() => given);
  const now = new Date();
  const timestamp = now.toISOString();
  const file = existing ?? join(sessionFolder(directory, cwd), `${timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`);
  const end = existing ? sessionEnd(await readFile(existing, 'utf8')) : { leaf: null, model: null };
  const lines: Record<string, unknown>[] = existing ? [] : [{ type: 'session', version: 3, id: sessionId, timestamp, cwd }];
  let parent = end.leaf;
  const entry = (fields: Record<string, unknown>) => {
    const id = randomBytes(4).toString('hex');
    lines.push({ id, parentId: parent, timestamp, [WRITTEN]: true, ...fields });
    parent = id;
  };
  const message = (body: Record<string, unknown>) => entry({ type: 'message', message: { ...body, timestamp: now.getTime() } });
  const assistant = (content: unknown[], stopReason: string) => message({
    role: 'assistant', content, api: 'openai-responses', provider: REPLAYED_PROVIDER, model: 'history', usage: NO_USAGE, stopReason
  });
  for (const step of entries) {
    if (step.type === 'user') message({ role: 'user', content: step.text });
    else if (step.type === 'assistant') assistant([{ type: 'text', text: step.text }], 'stop');
    else {
      const toolName = step.kind === 'command' ? 'bash' : apiName(step.name);
      const id = `call_${apiName(step.id)}`;
      assistant([{ type: 'toolCall', id, name: toolName, arguments: objectInput(step.input) }], 'toolUse');
      message({ role: 'toolResult', toolCallId: id, toolName, content: [{ type: 'text', text: failedOutput(step.output, step.failed) }], isError: step.failed === true });
    }
  }
  if (end.model) entry({ type: 'model_change', ...end.model });
  if (!existing) await mkdir(sessionFolder(directory, cwd), { recursive: true });
  await appendFile(file, lines.map(line => `${JSON.stringify(line)}\n`).join(''));
  return sessionId;
}

function sessionEnd(text: string): SessionEnd {
  const end: SessionEnd = { leaf: null, model: null };
  for (const line of text.split('\n')) {
    const record = parseObject(line);
    if (!record || record.type === 'session') continue;
    if (typeof record.id === 'string') end.leaf = record.id;
    if (record.type === 'model_change') end.model = { provider: String(record.provider), modelId: String(record.modelId) };
    if (record.type === 'message' && record.message?.role === 'assistant' && record.message.provider !== REPLAYED_PROVIDER) {
      end.model = { provider: String(record.message.provider), modelId: String(record.message.model) };
    }
  }
  return end;
}

/// Where a fork that drops the turn at `entryId` goes back to. History written in ahead of that turn
/// came after the last turn kept, and may be what the conversation went back before: the fork drops
/// it too, and what remains of it is written in again. Each write starts with a user message, which
/// is what Pi can fork from.
export async function forkPoint(directory: string, nativeId: string, entryId: string): Promise<string> {
  const file = await findSession(directory, nativeId);
  if (!file) return entryId;
  const entries = new Map<string, Record<string, any>>();
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    const record = parseObject(line);
    if (typeof record?.id === 'string') entries.set(record.id, record);
  }
  let point = entryId;
  for (let at = entries.get(entries.get(entryId)?.parentId); at?.[WRITTEN]; at = entries.get(at.parentId)) {
    if (at.type === 'message' && at.message?.role === 'user') point = at.id;
  }
  return point;
}

/// The summary of the session's last compaction.
export async function lastCompactionSummary(directory: string, nativeId: string): Promise<string | null> {
  const file = await findSession(directory, nativeId);
  if (!file) return null;
  let last: string | null = null;
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    const record = line.includes('"type":"compaction"') ? parseObject(line) : null;
    if (record?.type === 'compaction' && typeof record.summary === 'string' && record.summary) last = record.summary;
  }
  return last;
}

/// The window of a model that names none, and the reserve of settings that name none, as Pi has them.
const DEFAULT_WINDOW = 128_000;
const DEFAULT_RESERVE = 16_384;

interface PiSettings {
  defaultProvider?: string;
  defaultModel?: string;
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    modelOverrides?: Record<string, { reserveTokens?: number }>;
  };
}

/// Pi compacts past its window less its reserve. The project's settings go over the user's, and a
/// model's own reserve over both, each value by itself.
export function piContextLimit(user: PiSettings, project: PiSettings, model: string | null, windowOf: (model: string | null) => number | undefined): ContextLimit {
  const merged = { ...user, ...project };
  const compaction = { ...user.compaction, ...project.compaction };
  // A model's override is merged field by field too, as Pi merges its settings.
  const overrides: Record<string, { reserveTokens?: number }> = { ...user.compaction?.modelOverrides };
  for (const [id, override] of Object.entries(project.compaction?.modelOverrides ?? {})) overrides[id] = { ...overrides[id], ...override };
  const id = model ?? (merged.defaultProvider && merged.defaultModel ? `${merged.defaultProvider}/${merged.defaultModel}` : null);
  const window = windowOf(id) ?? DEFAULT_WINDOW;
  const reserve = (id ? overrides[id]?.reserveTokens : undefined) ?? compaction.reserveTokens ?? DEFAULT_RESERVE;
  return { window, compactAt: compaction.enabled === false ? null : Math.max(0, window - reserve) };
}
