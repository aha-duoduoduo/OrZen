import type { Item, Turn } from '../contracts/records.ts';
import type { Shape, TurnPart } from '../contracts/sections.ts';

// What a section's rows look like, counted from its items. The rules follow the apps' transcript
// (`TranscriptBuilder` in OrZenKit): `steps`, `paths` and the line counts must give what it gives,
// since a turn's header and summary are worked out from them; a shape only has to be near.

const text = (value: unknown): string => typeof value === 'string' ? value : '';
const shown = (item: Item): string => text(item.data.text).trim();

export const emptyShape = (): Shape =>
  ({ messages: 0, messageLines: 0, messageUnits: 0, blocks: 0, lines: 0, units: 0, code: 0, rows: 0, small: 0 });

export function addShape(to: Shape, from: Shape): void {
  for (const key of Object.keys(to) as (keyof Shape)[]) to[key] += from[key];
}

function units(line: string): number {
  let width = 0;
  for (let index = 0; index < line.length; index += 1) width += line.charCodeAt(index) >= 0x2e80 ? 2 : 1;
  return width;
}

function measure(value: string, into: Shape): void {
  let code = false, between = true;
  for (const line of value.split('\n')) {
    const words = line.trim();
    if (words.startsWith('```')) {
      code = !code;
      if (code) into.blocks += 1;
      between = true;
    } else if (code) {
      into.code += 1;
    } else if (!words) {
      between = true;
    } else if (words.startsWith('|')) {
      if (!/^[|:\-\s]+$/.test(words)) into.rows += 1;
      between = true;
    } else {
      if (between) into.blocks += 1;
      between = false;
      into.lines += 1;
      into.units += units(words);
    }
  }
}

function measureMessage(item: Item, into: Shape): void {
  const from = item.data.from as { kind?: string } | undefined;
  if (from?.kind === 'agent') {
    into.small += 1;
    return;
  }
  const words = shown(item);
  into.messages += 1;
  // A long one is folded to its first ten lines.
  const lines = words.split('\n').slice(0, 12);
  into.messageLines += words ? lines.length : 0;
  into.messageUnits += lines.reduce((sum, line) => sum + units(line), 0);
  if (Array.isArray(item.data.attachments) && item.data.attachments.length) into.small += 3;
}

/// Codex's calls about subagents that do not start one, as the apps know them.
const AGENT_CALLS = new Set(['wait', 'sendInput', 'sendMessage', 'followupTask', 'resumeAgent', 'closeAgent', 'interruptAgent', 'listAgents']);
/// Tools whose call the transcript leaves out.
const UNSEEN_TOOLS = new Set(['AskUserQuestion', 'ToolSearch']);

export const startsSubagent = (item: Item): boolean => item.kind === 'subagent' && !AGENT_CALLS.has(text(item.data.tool));

/// What an app needs of a long turn whichever part of it it holds: everything but the ordinary
/// steps and the words between them.
export const ESSENTIAL_KINDS = ['user', 'error', 'request', 'plan', 'subagent', 'notice', 'compaction'];
export const isEssential = (item: Item): boolean => ESSENTIAL_KINDS.includes(item.kind) || item.kind.startsWith('x.');

/// Words that can end a turn: the answer, not a word on its way.
export const isFinal = (item: Item): boolean => item.kind === 'assistant' && item.data.phase !== 'commentary' && shown(item) !== '';
export const isSaid = (item: Item): boolean => item.kind === 'assistant' && shown(item) !== '';

function isCountedStep(item: Item): boolean {
  if (isEssential(item)) return false;
  if (item.kind === 'assistant') return shown(item) !== '';
  if (UNSEEN_TOOLS.has(text(item.data.tool))) return false;
  if (item.kind === 'reasoning') return shown(item) !== '';
  return !text((item.data.display as { conversation?: unknown } | undefined)?.conversation);
}

/// The Host's notes of a stop, which the apps say in their own words.
const STOPPED = new Set(['已停止', 'Stopped']);

function lineChanges(item: Item): { added: number; removed: number } {
  let added = 0, removed = 0;
  const changes = Array.isArray(item.data.changes) ? item.data.changes as { diff?: unknown }[] : [];
  const diffs = changes.flatMap(change => typeof change.diff === 'string' ? [change.diff] : []);
  const input = item.data.input as { old_string?: unknown; new_string?: unknown } | undefined;
  if (diffs.length) {
    for (const line of diffs.flatMap(diff => diff.split('\n'))) {
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
      if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
    }
  } else if (typeof input?.old_string === 'string' && typeof input.new_string === 'string') {
    const lines = (value: string) => value ? value.split('\n') : [];
    const before = lines(input.old_string), after = lines(input.new_string);
    let head = 0, tail = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
    added = after.length - tail - head;
    removed = before.length - tail - head;
  }
  return { added, removed };
}

/// The part these items are of a long turn; `called`, the steps its requests ask about, which the
/// apps get with the requests.
export function turnPart(turnId: string, items: Item[], called: Set<string>, started: number | undefined): TurnPart {
  const part: TurnPart = { turnId, ...(started === undefined ? {} : { started }), steps: 0, paths: [], added: 0, removed: 0, opened: emptyShape() };
  const paths = new Set<string>();
  let stepping = false;
  for (const item of items) {
    if (isFinal(item)) part.final = item.position;
    if (isSaid(item)) delete part.note;
    else if (item.kind === 'notice' && shown(item) && !STOPPED.has(shown(item))) part.note = item.position;
    else if (isCountedStep(item) || ['plan', 'subagent', 'compaction'].includes(item.kind)) delete part.note;
    if (item.status === 'completed' && [item.data.tool, item.data.name].some(name => text(name).endsWith('conversation_reply'))) part.replied = true;
    if (item.kind === 'user') { measureMessage(item, part.opened); stepping = false; continue; }
    if (isSaid(item)) { measure(text(item.data.text), part.opened); stepping = false; }
    else if (!stepping) { part.opened.small += 1; stepping = true; }
    if (called.has(item.id)) continue;
    if (isCountedStep(item)) part.steps += 1;
    if (item.kind === 'file_change' && item.status === 'completed') {
      for (const change of Array.isArray(item.data.changes) ? item.data.changes as { path?: unknown }[] : []) {
        if (typeof change.path === 'string' && !change.path.includes('/.claude/plans/')) paths.add(change.path);
      }
      const counts = lineChanges(item);
      part.added += counts.added;
      part.removed += counts.removed;
    }
  }
  part.paths = [...paths];
  return part;
}

/// A turn another conversation started, which a coordinator folds into a line.
export const isExchange = (turn: Turn): boolean => (turn as { ext?: Record<string, unknown> }).ext?.relay != null;

/// A schedule's turn that found nothing new, folded into its message's line.
export const foundNothing = (turn: Turn): boolean =>
  (turn as { ext?: { automation?: { nothingNew?: boolean } } }).ext?.automation?.nothingNew === true;

/// What a turn shows with its work folded, of the part these items are: its messages and header
/// where it begins, its answer where it ends.
export function foldedShape(items: Item[], turn: Turn | null, begins: boolean, ends: boolean, into: { shape: Shape; exchange: Shape }): void {
  const shape = turn && isExchange(turn) ? into.exchange : into.shape;
  // A rewound turn folds with those around it into one line.
  if (turn?.reverted) return;
  const firstWork = items.findIndex(item => item.kind !== 'user');
  const leading = firstWork < 0 ? items : items.slice(0, firstWork);
  if (begins) {
    for (const item of leading) if (item.kind === 'user') measureMessage(item, shape);
    if (items.some(item => isCountedStep(item) && item.kind !== 'assistant')) shape.small += 1;
  }
  for (const item of items) if (item.kind === 'error') into.shape.small += 1;
  if (!turn || !ends) return;
  const answer = items.findLast(isFinal);
  if (answer) {
    measure(text(answer.data.text), shape);
    shape.small += 1;
  }
  if (turn.alert) measure(turn.alert, into.shape);
}
