import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { HistoryEntry } from '../../contracts/agents.ts';
import { fileLines, parseObject } from '../jsonl.ts';
import { apiName, failedOutput, objectInput } from '../replay.ts';
import { textParts } from '../tools.ts';
import { projectFolder, sessionFile, settled } from './session-files.ts';

/// What the entries of a record name as their writer when no Claude Code wrote them.
const REPLAYED_MODEL = 'orzen-history';
const FALLBACK_VERSION = '2.1.0';

/// Appends history to a session's record, or starts a record with it, before Claude Code opens the
/// session: Claude Code reads the record when it resumes. Returns the session's ID.
export async function appendToRecord(home: string, nativeId: string | null, cwd: string, entries: HistoryEntry[]): Promise<string> {
  const sessionId = nativeId ?? randomUUID();
  const existing = nativeId ? await sessionFile(home, nativeId) : null;
  if (nativeId && !existing) throw new Error('找不到这个 Claude Code 会话');
  if (nativeId) await settled(nativeId);
  // Claude Code names the folder for the path it runs in, symbolic links resolved.
  const folder = projectFolder(home, await realpath(cwd).catch(() => cwd));
  const file = existing ?? join(folder, `${sessionId}.jsonl`);
  const end = existing ? await recordEnd(existing) : { leaf: null, version: FALLBACK_VERSION };
  await mkdir(existing ? join(existing, '..') : folder, { recursive: true });
  await appendFile(file, recordLines(sessionId, cwd, end, entries).map(line => `${JSON.stringify(line)}\n`).join(''));
  return sessionId;
}

/// What comes next follows: the record's last entry on the main line, of any type. Claude Code goes
/// on from there when it resumes, and an entry after an earlier one would be a branch it leaves out.
async function recordEnd(file: string): Promise<{ leaf: string | null; version: string }> {
  let leaf: string | null = null;
  let version = FALLBACK_VERSION;
  for await (const text of fileLines(file)) {
    const record = parseObject(text);
    if (!record || record.isSidechain || typeof record.uuid !== 'string') continue;
    leaf = record.uuid;
    if (typeof record.version === 'string') version = record.version;
  }
  return { leaf, version };
}

function recordLines(sessionId: string, cwd: string, end: { leaf: string | null; version: string }, entries: HistoryEntry[]): Record<string, unknown>[] {
  let parent = end.leaf;
  const timestamp = new Date().toISOString();
  const line = (type: 'user' | 'assistant', message: Record<string, unknown>) => {
    const uuid = randomUUID();
    const written = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId, version: end.version, gitBranch: '', uuid, timestamp, type, message };
    parent = uuid;
    return written;
  };
  const assistant = (content: unknown[]) => ({
    id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant', model: REPLAYED_MODEL, content,
    stop_reason: content.some(block => (block as { type?: string }).type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 }
  });
  return entries.flatMap(entry => {
    switch (entry.type) {
      case 'user': return [line('user', { role: 'user', content: entry.text })];
      case 'assistant': return [line('assistant', assistant([{ type: 'text', text: entry.text }]))];
      case 'tool': {
        const id = `toolu_${apiName(entry.id)}`;
        return [
          line('assistant', assistant([{ type: 'tool_use', id, name: entry.kind === 'command' ? 'Bash' : apiName(entry.name), input: objectInput(entry.input) }])),
          line('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: failedOutput(entry.output, entry.failed), ...(entry.failed ? { is_error: true } : {}) }] })
        ];
      }
    }
  });
}

/// The summary of the session's last compaction, as another agent can read it: Claude Code wraps it
/// in what it tells itself to go on without asking and where its record is, which is no one else's.
export async function lastCompactionSummary(home: string, nativeId: string): Promise<string | null> {
  const file = await sessionFile(home, nativeId);
  if (!file) return null;
  let last: string | null = null;
  for await (const text of fileLines(file)) {
    if (!text.includes('"isCompactSummary":true')) continue;
    const record = parseObject(text);
    const content = (record?.message as { content?: unknown } | undefined)?.content;
    const said = textParts(content, '');
    if (said) last = said;
  }
  return last === null ? null : summaryBody(last);
}

export function summaryBody(text: string): string {
  const start = text.search(/^Summary:/m);
  const body = start < 0 ? text : text.slice(start + 'Summary:'.length);
  const end = body.search(/^(If you need specific details from before compaction|Continue the conversation from where it left off|The messages after this summary)/m);
  return (end < 0 ? body : body.slice(0, end)).trim();
}
