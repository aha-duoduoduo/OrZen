// What the demo Host's stand-in agents share (scripts/demo-host.sh): the playbook they answer
// from, the pace they answer at, the files they change and the Host tools they call. Each agent's
// own program (claude.ts, codex.ts, acp.ts, pi.ts here) speaks its protocol and walks a turn's
// steps with these. No model is ever called.
//
// DEMO_PLAYBOOK: a JSON file `{ "turns": { "<prompt>": { "steps": [...] } } }`. A prompt is
// matched whole first, then by the key it contains nearest its end (a message another
// conversation sent arrives with words around it). DEMO_PACE_FILE: a file holding `instant` while the demo world is
// seeded; anything else, or none, is the live pace the recordings use, the same every time.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export interface Question {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/// A tool call. `name` is the kind, which each agent writes as its own tool:
/// command (`input.command`), read (`input.path`), search (`input.pattern`, `input.path`),
/// edit (`input.path`, `input.edits: [old, new][]`), write (`input.path`, `input.content`),
/// web_search (`input.query`), web_fetch (`input.url`), or any other name for an MCP-like tool.
/// edit and write change the file in the conversation's folder for real, so the turn's changes
/// show as they would. `output` is what the tool gives back; `seconds` how long it runs live.
export interface ToolStep {
  name: string;
  input: Record<string, unknown>;
  output?: string;
  seconds?: number;
  failed?: boolean;
}

export type Step =
  /// Thinking, shown folded.
  | { think: string }
  /// Text of the answer. Several in a turn are the pieces said between tool calls.
  | { say: string }
  | { tool: ToolStep }
  /// A question card; the steps after it run once it is answered.
  | { ask: Question[] }
  /// Asks to run `tool` (a ToolStep, run once allowed); a refusal ends the turn.
  | { permission: ToolStep }
  /// One of the Host's own tools (conversation_send, notify_user, delegate_task, team_task_add,
  /// team_set_role, set_project_icon, …), through the MCP server the Host gave the session.
  | { host: string; args: Record<string, unknown> }
  /// A to-do list, as the agents that keep one show it.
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
  /// A list plays its turns one after another, each time the prompt comes again (a schedule's).
  turns: Record<string, Turn | Turn[]>;
}

let loaded: Playbook | null = null;
export function playbook(): Playbook {
  if (!loaded) loaded = process.env.DEMO_PLAYBOOK ? JSON.parse(readFileSync(process.env.DEMO_PLAYBOOK, 'utf8')) as Playbook : { turns: {} };
  return loaded;
}

let lastPrompt = '';

/// The turn a prompt plays, or one that says it has no script for it.
export function turnFor(prompt: string): Turn {
  const text = prompt.trim();
  lastPrompt = text;
  const turns = playbook().turns;
  // The Host puts its context (other conversations at work in the folder, their words among it)
  // ahead of what was typed: the key ending last is the one typed, the longest of those ending there.
  const end = (candidate: string) => text.lastIndexOf(candidate) + candidate.length;
  const key = turns[text] ? text : Object.keys(turns).filter(candidate => text.includes(candidate)).sort((a, b) => end(b) - end(a) || b.length - a.length)[0];
  if (key) return next(key, turns[key]!);
  return { steps: [{ say: process.env.DEMO_LANGUAGE === 'en' ? 'Done.' : '好的。' }] };
}

/// The next of a prompt's turns: how many times each came is kept beside the pace file, as each
/// conversation runs in a process of its own.
function next(key: string, turn: Turn | Turn[]): Turn {
  if (!Array.isArray(turn)) return turn;
  const file = `${process.env.DEMO_PACE_FILE ?? ''}.played.json`;
  let played: Record<string, number> = {};
  try {
    played = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;
  } catch {
    // None played yet.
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

// The live pace, fixed so every recording is the same: pieces of a few characters (CJK) or a word
// or two, at a steady rhythm a little uneven, as a model's are.
const SIZES = [3, 5, 4, 6, 2, 5, 4, 3];
const GAPS = [0.045, 0.06, 0.05, 0.07, 0.04, 0.055];

/// The text in the pieces it is said in, each handed on after its pause; whole when instant.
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
      // Whole words, one or two of them.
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

/// Applies an edit or write step to the file in `cwd`, as the tool would; the text it held before
/// and holds after, for the agents that report a diff.
export function applyFile(cwd: string, step: ToolStep): { path: string; before: string; after: string } | null {
  if (step.name !== 'edit' && step.name !== 'write') return null;
  const relative = String(step.input.path ?? '');
  const path = isAbsolute(relative) ? relative : join(cwd, relative);
  let before = '';
  try {
    before = readFileSync(path, 'utf8');
  } catch {
    // A new file.
  }
  let after = before;
  if (step.name === 'write') after = String(step.input.content ?? '');
  else for (const [old, replacement] of (step.input.edits ?? []) as [string, string][]) after = after.includes(old) ? after.replace(old, replacement) : `${after}${replacement}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, after);
  return { path, before, after };
}

/// A unified diff of a change, short, for the agents whose tools report one.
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
