import { isAbsolute, relative, resolve } from 'node:path';
import { REMOTE_TOOLS_SERVER } from '../contracts/agents.ts';
import type { InlineMedia } from '../contracts/agents.ts';
import type { ItemKind } from '../contracts/records.ts';

export interface ToolItem {
  kind: ItemKind;
  data: Record<string, unknown>;
}

export function classifyTool(tool: string, input: unknown): ToolItem {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const base = { tool, input: args };
  const name = tool.toLowerCase();
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = tool.split('__');
    if (server === REMOTE_TOOLS_SERVER) return classifyTool(rest.join('__'), input);
    return { kind: 'tool', data: { ...base, server, name: rest.join('__') } };
  }
  switch (name) {
    case 'bash':
      return { kind: 'command', data: { ...base, command: text(args.command), description: text(args.description) } };
    case 'read':
    case 'notebookread':
      return { kind: 'search', data: { ...base, path: text(args.file_path ?? args.notebook_path ?? args.path) } };
    case 'grep':
    case 'glob':
    case 'find':
    case 'ls':
      return { kind: 'search', data: { ...base, pattern: text(args.pattern), path: text(args.path) } };
    case 'write':
    case 'edit':
    case 'multiedit':
    case 'notebookedit':
      return {
        kind: 'file_change',
        data: { ...base, changes: [{ path: text(args.file_path ?? args.notebook_path ?? args.path), kind: name === 'write' ? 'write' : 'update' }] }
      };
    case 'websearch':
      return { kind: 'web', data: { ...base, query: text(args.query) } };
    case 'webfetch':
      return { kind: 'web', data: { ...base, url: text(args.url) } };
    case 'task':
    case 'agent':
      return {
        kind: 'subagent',
        data: { ...base, description: text(args.description), prompt: text(args.prompt), agentType: text(args.subagent_type), model: text(args.model),
          effort: text(args.effort) }
      };
    case 'todowrite':
      return { kind: 'todo', data: { ...base, entries: todos(args.todos) } };
    case 'exitplanmode':
      return { kind: 'plan', data: { ...base, text: text(args.plan) } };
    default:
      return { kind: 'tool', data: base };
  }
}

export function permissionAction(kind: ItemKind): 'command' | 'file_change' | 'file_read' | 'tool' {
  if (kind === 'command') return 'command';
  if (kind === 'file_change') return 'file_change';
  if (kind === 'search') return 'file_read';
  return 'tool';
}

export function inlineMedia(value: unknown): InlineMedia[] {
  if (Array.isArray(value)) return value.flatMap(inlineMedia);
  if (!value || typeof value !== 'object') return [];
  const part = value as Record<string, any>;
  if (Array.isArray(part.content)) return inlineMedia(part.content);
  if (part.type === 'image' || part.type === 'audio') {
    const data = part.data ?? part.source?.data;
    const mimeType = part.mimeType ?? part.source?.media_type;
    return typeof data === 'string' && typeof mimeType === 'string' ? [{ mimeType, data }] : [];
  }
  if (part.type === 'inputImage' || part.type === 'input_image') {
    const address = /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s.exec(String(part.imageUrl ?? part.image_url ?? ''));
    return address ? [{ mimeType: address[1]!, data: address[2]! }] : [];
  }
  return [];
}

/// The text blocks of content, joined. Claude Code, Codex and Pi write content as a string, or as
/// blocks with `{ type: 'text', text }` among them.
export function textParts(content: unknown, separator = '\n'): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(block => (block?.type === 'text' ? String(block.text ?? '') : '')).filter(Boolean).join(separator);
}

export function withoutInlineData(output: string): string {
  return output.length < 256 ? output : output.replace(INLINE_DATA, '$1…').replace(BASE64_RUN, '…');
}

const INLINE_DATA = /(data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,)[A-Za-z0-9+/=]{64,}/g;
const BASE64_RUN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{2000,}={0,2}/g;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function todos(value: unknown): { text: string; status: string }[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry: Record<string, unknown>) => ({
    text: String(entry?.content ?? entry?.text ?? ''),
    status: String(entry?.status ?? 'pending')
  }));
}

/// The `machine` tools marked read-only (`readOnlyHint`, agents/remote/tools.ts).
const READING = new Set(['Read', 'Glob', 'Grep']);

/// Whether a `machine` tool call a lent agent asks for goes ahead without asking the user: one that
/// only reads, and, where the conversation's mode lets the agent change files in its working
/// directory (`edits`), a change to a file there. A command is always asked for: no sandbox holds
/// it in on the borrowing machine.
export function machineToolAllowed(tool: string, input: unknown, remote: { cwd: string }, edits: boolean): boolean {
  if (READING.has(tool)) return true;
  if (!edits || (tool !== 'Write' && tool !== 'Edit')) return false;
  const path = (input as { file_path?: unknown } | null)?.file_path;
  if (typeof path !== 'string' || !path) return false;
  const inside = relative(remote.cwd, resolve(remote.cwd, path));
  return !inside.startsWith('..') && !isAbsolute(inside);
}
