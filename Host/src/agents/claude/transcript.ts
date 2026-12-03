import { open } from 'node:fs/promises';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { NativeSessionSource } from '../../contracts/records.ts';
import type { AgentItemEvent } from '../../contracts/agents.ts';
import { fileLines, parseObject } from '../jsonl.ts';
import { textParts } from '../tools.ts';
import { sessionFile } from './session-files.ts';

// A session's record read whole. The SDK reads a record from its last compaction on, which leaves
// a long session with its last few turns; this follows the conversation back past each compaction
// to its first message.

/// A step of the conversation as the record keeps it: a message, one the user sent while Claude
/// worked, the report of a subagent that worked in the background, or the point where the context
/// was compacted.
export type RecordedEntry =
  | { kind: 'message'; message: RecordedMessage; at: string | null }
  | { kind: 'steer'; uuid: string; text: string; at: string | null }
  | { kind: 'notification'; notification: RecordedNotification; at: string | null }
  | { kind: 'compaction'; uuid: string; trigger: string; at: string | null };

/// What Claude Code tells the model when background work ends, in the SDK's words.
interface RecordedNotification {
  type: 'system';
  subtype: 'task_notification';
  tool_use_id: string;
  status: string;
  summary: string;
  usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
}

interface RecordedMessage {
  type: 'user' | 'assistant';
  uuid: string;
  session_id: string;
  message: unknown;
  parent_tool_use_id: null;
}

interface SessionRecord {
  /// The folder it ran in, from its first entry that says.
  cwd: string;
  entries: AsyncIterable<RecordedEntry>;
  source: NativeSessionSource | null;
}

interface Link {
  parent: string | null;
  logical: string | null;
  line: number;
  boundary: boolean;
}

export async function sessionRecord(home: string, nativeId: string): Promise<SessionRecord | null> {
  const file = await sessionFile(home, nativeId);
  if (!file) return null;
  const { lines, cwd, source } = await mainLines(file);
  return { cwd, entries: entries(file, lines), source };
}

/// The folder a session ran in, from the start of its record. The SDK's summary leaves it out when
/// the record opens with large entries (a snapshot of the files) that fill the part it reads.
export async function recordedCwd(home: string, nativeId: string): Promise<string> {
  const file = await sessionFile(home, nativeId);
  if (!file) return '';
  let read = 0;
  for await (const record of records(file)) {
    if (typeof record.cwd === 'string' && record.cwd) return record.cwd;
    if ((read += 1) >= 200) break;
  }
  return '';
}

/// Read old imports' launch metadata without opening the model or replaying the session.
export async function recordedSource(home: string, nativeId: string): Promise<NativeSessionSource | null> {
  if (!/^[\w-]+$/.test(nativeId)) return null;
  const file = await sessionFile(home, nativeId);
  if (!file) return null;
  let seen = 0;
  for await (const record of records(file)) {
    const source = launchSource(record);
    if (source) return source;
    if (++seen >= 200) break;
  }
  return null;
}

function launchSource(record: Record<string, unknown>): NativeSessionSource | null {
  const kind = typeof record.entrypoint === 'string' ? record.entrypoint.trim().slice(0, 120) : '';
  return kind && !record.isSidechain ? { kind } : null;
}

const COST_STATE = Buffer.from('"type":"cost-state"');
/// How far from the end a record is searched for what Claude Code wrote as it last exited.
const COST_STATE_SEARCH_BYTES = 8 * 1024 * 1024;

/// What a session has used so far, by model, as Claude Code wrote it when it last exited: the
/// totals the Agent SDK reports go on from there when it resumes the session.
export async function recordedUsage(home: string, nativeId: string): Promise<Record<string, unknown> | null> {
  const file = await sessionFile(home, nativeId);
  const handle = file ? await open(file, 'r').catch(() => null) : null;
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - COST_STATE_SEARCH_BYTES);
    const tail = Buffer.alloc(size - start);
    await handle.read(tail, 0, tail.length, start);
    const at = tail.lastIndexOf(COST_STATE);
    if (at < 0) return null;
    const end = tail.indexOf(10, at);
    const usage = parseObject(tail.subarray(tail.lastIndexOf(10, at) + 1, end < 0 ? tail.length : end).toString('utf8'))?.modelUsage;
    return usage && typeof usage === 'object' ? usage as Record<string, unknown> : null;
  } finally {
    await handle.close();
  }
}

/// The lines of the conversation as it stands: back from its last message along each entry's
/// parent; at a compaction, on from the last entry before it, which is where the conversation
/// was. Branches left by going back to an earlier turn, and subagents' own entries, stay out.
async function mainLines(file: string): Promise<{ lines: Set<number>; cwd: string; source: NativeSessionSource | null }> {
  const links = new Map<string, Link>();
  const main: { line: number; uuid: string }[] = [];
  let leaf: string | null = null;
  let cwd = '';
  let source: NativeSessionSource | null = null;
  let line = -1;
  for await (const record of records(file)) {
    line += 1;
    if (!cwd && typeof record.cwd === 'string') cwd = record.cwd;
    source ??= launchSource(record);
    const uuid = typeof record.uuid === 'string' ? record.uuid : null;
    if (!uuid) continue;
    links.set(uuid, {
      parent: typeof record.parentUuid === 'string' ? record.parentUuid : null,
      logical: typeof record.logicalParentUuid === 'string' ? record.logicalParentUuid : null,
      line, boundary: record.type === 'system' && record.subtype === 'compact_boundary'
    });
    if (record.isSidechain) continue;
    if (['user', 'assistant', 'attachment'].includes(String(record.type))) main.push({ line, uuid });
    if (record.type === 'user' || record.type === 'assistant') leaf = uuid;
  }
  const lines = new Set<number>();
  const seen = new Set<string>();
  let at = leaf;
  while (at && !seen.has(at)) {
    seen.add(at);
    const link = links.get(at);
    if (!link) break;
    lines.add(link.line);
    if (link.parent) {
      at = link.parent;
      continue;
    }
    if (!link.boundary) break;
    // An older compaction names the entry before it; a newer one that keeps the latest messages
    // names one after it, among those it keeps.
    const named = link.logical ? links.get(link.logical) : undefined;
    at = named && named.line < link.line ? link.logical : lastBefore(main, link.line);
  }
  return { lines, cwd, source };
}

function lastBefore(main: { line: number; uuid: string }[], line: number): string | null {
  return main.findLast(entry => entry.line < line)?.uuid ?? null;
}

async function* entries(file: string, lines: Set<number>): AsyncIterable<RecordedEntry> {
  let line = -1;
  for await (const text of fileLines(file)) {
    line += 1;
    if (!lines.has(line)) continue;
    const record = parseObject(text);
    const entry = record ? recordedEntry(record) : null;
    if (entry) yield entry;
  }
}

/// One line of a session record as a step of the conversation; null for the lines that are not
/// one (snapshots of files, settings, the requests Claude Code logs).
export function recordedEntry(record: Record<string, unknown>): RecordedEntry | null {
  const at = typeof record.timestamp === 'string' ? record.timestamp : null;
  const uuid = String(record.uuid);
  const notice = record.type === 'user' && !byUser(record.origin) ? notification(textParts((record.message as { content?: unknown } | undefined)?.content, '').trim()) : null;
  if (notice) return { kind: 'notification', notification: notice, at };
  if ((record.type === 'user' && !record.isMeta && !record.isCompactSummary && byUser(record.origin)) || record.type === 'assistant') {
    return {
      kind: 'message', at,
      message: { type: record.type, uuid, session_id: String(record.sessionId ?? ''), message: lighter(record.message), parent_tool_use_id: null }
    };
  }
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    const metadata = record.compactMetadata as { trigger?: unknown } | undefined;
    return { kind: 'compaction', uuid, trigger: typeof metadata?.trigger === 'string' ? metadata.trigger : 'manual', at };
  }
  if (record.type !== 'attachment') return null;
  const attachment = record.attachment as { type?: unknown; prompt?: unknown; commandMode?: unknown; origin?: unknown } | undefined;
  const queued = attachment?.type === 'queued_command';
  const typed = queued && (attachment.commandMode ?? 'prompt') === 'prompt' && byUser(attachment.origin);
  const text = typed ? textParts(attachment.prompt, '').trim() : '';
  const queuedNotice = queued && attachment.commandMode === 'task-notification' ? notification(textParts(attachment.prompt, '').trim()) : null;
  if (text) return { kind: 'steer', uuid, text, at };
  if (queuedNotice) return { kind: 'notification', notification: queuedNotice, at };
  return null;
}

/// Pictures keep their place in a message, not their bytes: what becomes of a message keeps none.
function lighter(message: unknown): unknown {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return message;
  const strip = (block: Record<string, unknown>): Record<string, unknown> => {
    if (block?.type === 'image') return { type: 'image' };
    if (block?.type === 'tool_result' && Array.isArray(block.content)) return { ...block, content: block.content.map(strip) };
    return block;
  };
  return { ...(message as object), content: content.map(strip) };
}

/// Written by the user, not a notice of finished background work Claude Code hands on as a message.
function byUser(origin: unknown): boolean {
  const kind = (origin as { kind?: unknown } | null | undefined)?.kind;
  return kind === undefined || kind === null || kind === 'human';
}

/// A task's notice, `<task-notification>` with a tag for each field, as the SDK would have said it.
function notification(text: string): RecordedNotification | null {
  const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();
  const toolUseId = field('tool-use-id');
  if (!text.startsWith('<task-notification>') || !toolUseId) return null;
  const count = (name: string) => {
    const value = Number(field(name));
    return Number.isFinite(value) ? value : undefined;
  };
  return {
    type: 'system', subtype: 'task_notification', tool_use_id: toolUseId, status: field('status') ?? 'completed',
    summary: field('result') ?? field('summary') ?? '',
    usage: { total_tokens: count('subagent_tokens'), tool_uses: count('tool_uses'), duration_ms: count('duration_ms') }
  };
}

async function* records(file: string): AsyncIterable<Record<string, unknown>> {
  for await (const text of fileLines(file)) yield parseObject(text) ?? {};
}

/// An entry as the Agent SDK says it live, for the mapping its messages take: the record and a
/// running session name items alike.
export function asSdkMessage(entry: Exclude<RecordedEntry, { kind: 'steer' }>): SDKMessage {
  const message = entry.kind === 'compaction'
    ? { type: 'system', subtype: 'compact_boundary', uuid: entry.uuid, compact_metadata: { trigger: entry.trigger } }
    : entry.kind === 'notification' ? entry.notification : entry.message;
  return message as unknown as SDKMessage;
}

/// What a user message in the record is: what someone typed, or what Claude Code writes in that
/// place, a stop or what a local command printed. Tool results are not any of these.
type UserMessage = ({ kind: 'said' | 'printed'; text: string } | { kind: 'stop' }) & { uuid: string };

const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;
const LOCAL_OUTPUT = /^<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>$/;

/// The entry as a user message; null for any other entry.
export function userMessage(entry: RecordedEntry): UserMessage | null {
  if (entry.kind !== 'message' || entry.message.type !== 'user') return null;
  const content = (entry.message.message as { content?: unknown } | undefined)?.content;
  if (!typed(content)) return null;
  const uuid = entry.message.uuid;
  const said = textParts(content).trim();
  if (INTERRUPTED.test(said)) return { kind: 'stop', uuid };
  const printed = LOCAL_OUTPUT.exec(said)?.[1];
  return printed === undefined ? { kind: 'said', text: said, uuid } : { kind: 'printed', text: printed.trim(), uuid };
}

/// What a local command printed, as the notice that shows it.
export function printedNotice(printed: { uuid: string; text: string }): AgentItemEvent {
  return { type: 'item', nativeId: printed.uuid, kind: 'notice', status: 'completed', data: { text: printed.text, level: 'info' } };
}

/// What the user typed: text or images, not the results of tool calls.
function typed(content: unknown): boolean {
  if (typeof content === 'string') return true;
  return Array.isArray(content) && content.some(block => block?.type === 'text' || block?.type === 'image')
    && !content.some(block => block?.type === 'tool_result');
}
