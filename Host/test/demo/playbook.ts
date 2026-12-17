import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export interface Question {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

export interface ToolStep {
  name: string;
  input: Record<string, unknown>;
  output?: string;
  seconds?: number;
  failed?: boolean;
}

export type Step =
  | { think: string }
  | { say: string }
  | { tool: ToolStep }
  | { ask: Question[] }
  | { permission: ToolStep }
  | { host: string; args: Record<string, unknown> }
  | { todo: { title: string; status: 'pending' | 'in_progress' | 'completed' }[] }
  /// A pause, kept even when instant: a turn that waits for others, or with an hour or more, one
  /// left running for the recordings to find at work.
  | { wait: number }
  /// Until the project's conversation of this title is not running (Codex's stand-in only): a
  /// message sent to it while it runs joins its turn instead of starting one.
  | { idle: string };

export interface Turn {
  steps: Step[];
  /// Tokens the session holds after the turn, for the context ring.
  context?: number;
}

export interface Playbook {
  turns: Record<string, Turn | Turn[]>;
}

let loaded: Playbook | null = null;
export function playbook(): Playbook {
  if (!loaded) loaded = process.env.DEMO_PLAYBOOK ? JSON.parse(readFileSync(process.env.DEMO_PLAYBOOK, 'utf8')) as Playbook : { turns: {} };
  return loaded;
}

let lastPrompt = '';

export function turnFor(prompt: string): Turn {
  const text = prompt.trim();
  lastPrompt = text;
  const turns = playbook().turns;
  const end = (candidate: string) => text.lastIndexOf(candidate) + candidate.length;
  const key = turns[text] ? text : Object.keys(turns).filter(candidate => text.includes(candidate)).sort((a, b) => end(b) - end(a) || b.length - a.length)[0];
  if (key) return next(key, turns[key]!);
  return { steps: [{ say: process.env.DEMO_LANGUAGE === 'en' ? 'Done.' : '好的。' }] };
}

function next(key: string, turn: Turn | Turn[]): Turn {
  if (!Array.isArray(turn)) return turn;
  const file = `${process.env.DEMO_PACE_FILE ?? ''}.played.json`;
  let played: Record<string, number> = {};
  try {
    played = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;
  } catch {
  }
  const index = played[key] ?? 0;
  played[key] = index + 1;
  if (process.env.DEMO_PACE_FILE) writeFileSync(file, JSON.stringify(played));
  return turn[Math.min(index, turn.length - 1)]!;
}

export function instant(): boolean {
  try {
    return readFileSync(process.env.DEMO_PACE_FILE ?? '', 'utf8').trim() === 'instant';
  } catch {
    return false;
  }
}

/// A pause, skipped when instant unless `kept` (a `wait` step's).
export const sleep = (seconds: number, kept = false) => ((instant() && !kept) || seconds <= 0 ? Promise.resolve() : new Promise<void>(resolve => setTimeout(resolve, seconds * 1000)));

const SIZES = [3, 5, 4, 6, 2, 5, 4, 3];
const GAPS = [0.045, 0.06, 0.05, 0.07, 0.04, 0.055];

export async function stream(text: string, piece: (delta: string) => void | Promise<void>): Promise<void> {
  if (instant()) {
    await piece(text);
    return;
  }
  const wide = /[　-鿿＀-￯]/.test(text);
  let at = 0;
  for (let index = 0; at < text.length; index += 1) {
    let size = SIZES[index % SIZES.length]!;
    if (!wide) {
      const words = size % 2 ? 2 : 1;
      let end = at;
      for (let word = 0; word < words && end < text.length; word += 1) {
        const next = text.slice(end).search(/\s\S/);
        end = next < 0 ? text.length : end + next + 1;
      }
      size = end - at;
    }
    await piece(text.slice(at, at + size));
    at += size;
    await sleep(GAPS[index % GAPS.length]!);
  }
}

export function applyFile(cwd: string, step: ToolStep): { path: string; before: string; after: string } | null {
  if (step.name !== 'edit' && step.name !== 'write') return null;
  const relative = String(step.input.path ?? '');
  const path = isAbsolute(relative) ? relative : join(cwd, relative);
  let before = '';
  try {
    before = readFileSync(path, 'utf8');
  } catch {
  }
  let after = before;
  if (step.name === 'write') after = String(step.input.content ?? '');
  else for (const [old, replacement] of (step.input.edits ?? []) as [string, string][]) after = after.includes(old) ? after.replace(old, replacement) : `${after}${replacement}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, after);
  return { path, before, after };
}

export function diff(path: string, before: string, after: string): string {
  const old = before ? before.split('\n') : [];
  const next = after.split('\n');
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start += 1;
  let end = 0;
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end += 1;
  const removed = old.slice(start, old.length - end);
  const added = next.slice(start, next.length - end);
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)].join('\n');
}

export interface HostServer {
  name: string;
  url?: string;
  headers?: Record<string, string>;
}

let calls = 0;
/// Calls one of the Host's tools through its MCP server; what it answered, as text. `$task` in an
/// argument is the board's task the turn's message handed out (`任务 <id>：…`), as an agent
/// marking its task done names it.
/// Waits, a minute at most, until the project's conversation `title` is not running.
export async function untilIdle(servers: HostServer[], title: string): Promise<void> {
  for (let tries = 0; tries < 120; tries++) {
    const { text, ok } = await callHost(servers, 'project_conversations', {}).catch(() => ({ text: '', ok: false }));
    if (ok) {
      const listed = (JSON.parse(text) as { projects?: { conversations?: { title?: string; status?: string }[] }[] }).projects ?? [];
      const found = listed.flatMap(project => project.conversations ?? []).find(conversation => conversation.title === title);
      if (found && found.status !== 'running') return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

export async function callHost(servers: HostServer[], name: string, given: Record<string, unknown>): Promise<{ text: string; ok: boolean }> {
  const task = /任务 ([0-9a-z]+)：/.exec(lastPrompt)?.[1] ?? '';
  const args = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, value === '$task' ? task : value]));
  const server = servers.find(candidate => candidate.name === 'orzen' && candidate.url) ?? servers.find(candidate => candidate.url);
  if (!server?.url) return { text: 'no tool server', ok: false };
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(server.headers ?? {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++calls, method: 'tools/call', params: { name, arguments: args } })
  });
  const body = await response.text();
  try {
    const result = (JSON.parse(body) as { result?: { content?: { text?: string }[]; isError?: boolean } }).result;
    return { text: result?.content?.map(part => part.text ?? '').join('\n') ?? body, ok: response.ok && !result?.isError };
  } catch {
    return { text: body, ok: response.ok };
  }
}
