import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import type { AgentItemEvent, HistoryTurn, NativeSessionSummary } from '../../contracts/agents.ts';
import { ClaudeMessageMapper } from './mapping.ts';
import { asSdkMessage, printedNotice, userMessage, type RecordedEntry } from './transcript.ts';

export function sessionSummary(info: SDKSessionInfo): NativeSessionSummary {
  return {
    nativeId: info.sessionId,
    title: info.customTitle ?? info.summary ?? info.firstPrompt ?? '',
    cwd: info.cwd ?? '',
    createdAt: info.createdAt ? new Date(info.createdAt).toISOString() : null,
    updatedAt: new Date(info.lastModified).toISOString()
  };
}

/// A session record turned back into turns, through the same mapping live messages take. A turn
/// starts at each message the user typed and runs to the next; tool results, messages sent while
/// Claude worked and compactions belong to the turn, which takes its times from the record. A
/// subagent that worked in the background reports later, to the turn that started it.
export async function claudeTurns(entries: AsyncIterable<RecordedEntry> | Iterable<RecordedEntry>): Promise<{ turns: HistoryTurn[]; model: string | null }> {
  const mapper = new ClaudeMessageMapper();
  const turns: { turn: HistoryTurn; items: Map<string, AgentItemEvent> }[] = [];
  const owners = new Map<string, Map<string, AgentItemEvent>>();
  let items = new Map<string, AgentItemEvent>();
  let current: HistoryTurn | null = null;
  let model: string | null = null;
  const finish = () => {
    if (!current) return;
    current.nativeTurnId = mapper.lastEntryId;
    turns.push({ turn: current, items });
  };
  const add = (event: AgentItemEvent) => {
    const into = owners.get(event.nativeId) ?? items;
    owners.set(event.nativeId, into);
    const previous = into.get(event.nativeId);
    into.set(event.nativeId, previous ? { ...previous, ...event, data: { ...previous.data, ...event.data } } : event);
  };
  for await (const entry of entries) {
    const user = userMessage(entry);
    if (user?.kind === 'stop') {
      if (current) current.status = 'interrupted';
      if (current && entry.at) current.completedAt = entry.at;
      continue;
    }
    if (user?.kind === 'printed') {
      if (current && user.text) add(printedNotice(user));
      continue;
    }
    if (user?.kind === 'said') {
      finish();
      mapper.beginTurn();
      items = new Map();
      current = { text: command(user.text) ?? user.text, status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: entry.at, completedAt: entry.at };
    }
    if (!current) continue;
    if (entry.at) current.completedAt = entry.at;
    if (entry.kind === 'steer') {
      add({ type: 'item', nativeId: entry.uuid, kind: 'user', status: 'completed', data: { text: entry.text, attachments: [], from: { kind: 'user' }, delivery: 'steered' } });
      continue;
    }
    if (entry.kind === 'message' && entry.message.type === 'assistant') {
      const used = (entry.message.message as { model?: unknown }).model;
      if (typeof used === 'string' && used !== '<synthetic>') current.model = model = used;
    }
    for (const event of mapper.map(asSdkMessage(entry))) {
      if (event.type === 'item') add(event);
    }
  }
  finish();
  return {
    turns: turns.map(({ turn, items }) => ({
      ...turn,
      items: [...items.values()].map(({ nativeId, parentNativeId, kind, status, data }) => ({ nativeId, parentNativeId: parentNativeId ?? null, kind, status, data }))
    })),
    model
  };
}

/// A slash command as it was typed, from the tags Claude Code keeps it in.
function command(said: string): string | null {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(said)?.[1]?.trim();
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(said)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}
