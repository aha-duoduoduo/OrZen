import type { HostApi } from '../../contracts/extensions.ts';
import type { AttachmentRef, Item } from '../../contracts/records.ts';

const PAGE = 500;
const ITEM_LIMIT = 4_000;
const OUTPUT_LIMIT = 600;
/// How many of the handed-over messages' attachments go with it at most, the newest.
export const ATTACHMENT_LIMIT = 6;

/// The files a message came with.
export function attachedTo(item: Item): AttachmentRef[] {
  return item.kind === 'user' && Array.isArray(item.data.attachments) ? item.data.attachments as AttachmentRef[] : [];
}

/// Top-level items after `seen` and before `before`, leaving out turns the conversation went back
/// before.
export function unseen(host: HostApi, conversationId: string, seen: number, before: number): Item[] {
  const items: Item[] = [];
  const reverted = new Map<string, boolean>();
  const counts = (item: Item) => {
    if (!item.turnId) return true;
    if (!reverted.has(item.turnId)) reverted.set(item.turnId, Boolean(host.read.turn(item.turnId)?.reverted));
    return !reverted.get(item.turnId);
  };
  let after = seen;
  for (;;) {
    const page = host.read.itemsAfter(conversationId, after, PAGE);
    for (const item of page) if (item.position < before && !item.parentId && counts(item)) items.push(item);
    if (page.length < PAGE || (page.at(-1)?.position ?? before) >= before) return items;
    after = page.at(-1)!.position;
  }
}

/// The agent of each item's turn, each turn read once.
export function turnAgents(host: HostApi): (item: Item) => string | null {
  const agents = new Map<string, string | null>();
  return item => {
    if (!item.turnId) return null;
    if (!agents.has(item.turnId)) agents.set(item.turnId, host.read.turn(item.turnId)?.agent ?? null);
    return agents.get(item.turnId)!;
  };
}

/// The newest of these as lines within `limit` characters, oldest first, with the items they tell
/// of; `omitted` counts the lines that did not fit.
export function newestLines(items: Item[], agentOf: (item: Item) => string | null, limit: number): { lines: string[]; told: Item[]; omitted: number } {
  const lines: string[] = [];
  const told: Item[] = [];
  let used = 0;
  let omitted = 0;
  for (const item of [...items].reverse()) {
    const line = describe(item, agentOf(item));
    if (!line) continue;
    if (used + line.length > limit) {
      omitted += 1;
      continue;
    }
    lines.unshift(line);
    told.unshift(item);
    used += line.length;
  }
  return { lines, told, omitted };
}

/// One line of the handed-over history, or nothing for items that carry no conversation.
export function describe(item: Item, agent: string | null, outputLimit = OUTPUT_LIMIT): string | null {
  const data = item.data;
  const who = agent ?? 'agent';
  const text = (value: unknown, limit = ITEM_LIMIT) => clip(typeof value === 'string' ? value.trim() : '', limit);
  switch (item.kind) {
    case 'user': {
      const from = data.from as { kind?: string } | undefined;
      const sender = from?.kind === 'agent' ? 'Another agent' : from?.kind === 'extension' ? 'Host' : 'User';
      const files = attachedTo(item).map(attachment => attachment.name);
      return `[${sender}] ${text(data.text)}${files.length ? ` (attached: ${files.join(', ')})` : ''}`;
    }
    case 'assistant': return data.text ? `[${who}] ${text(data.text)}` : null;
    case 'plan': return `[${who} proposed a plan] ${text(data.text)}`;
    case 'command': return `[${who} ran] $ ${text(data.command, 500)}${output(data.output, outputLimit)}`;
    case 'file_change': {
      const changes = Array.isArray(data.changes) ? data.changes as { path?: string; kind?: string }[] : [];
      return `[${who} changed files] ${changes.map(change => `${change.kind ?? 'update'} ${change.path ?? ''}`).join(', ')}`;
    }
    case 'search': return `[${who} read] ${text(data.path ?? data.pattern ?? data.tool, 300)}`;
    case 'web': return `[${who} searched the web] ${text(data.query ?? data.url, 300)}`;
    case 'subagent': return `[${who} delegated] ${text(data.description ?? data.prompt, 500)}${output(data.output, outputLimit)}`;
    case 'tool': return `[${who} used ${text(data.tool, 120)}]${output(data.output, outputLimit)}`;
    case 'todo': {
      const entries = Array.isArray(data.entries) ? data.entries as { text?: string; status?: string }[] : [];
      return `[${who} todo] ${entries.map(entry => `${entry.status === 'completed' ? '✓' : '·'} ${entry.text ?? ''}`).join('; ')}`;
    }
    case 'error': return `[Failed] ${text(data.message, 500)}`;
    case 'request': {
      if (data.request !== 'question' || !Array.isArray(data.questions)) return null;
      const questions = data.questions as { id: string; question: string }[];
      const answers = (data.answer as { answers?: Record<string, string[]> } | undefined)?.answers ?? {};
      return `[${who} asked] ${questions.map(question => `${text(question.question, 500)}${answers[question.id]?.length ? ` → ${answers[question.id]!.join(', ')}` : ''}`).join('; ')}`;
    }
    default: return null;
  }
}

function output(value: unknown, limit: number): string {
  return typeof value === 'string' && value.trim() ? ` → ${clip(value.trim(), limit)}` : '';
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}
