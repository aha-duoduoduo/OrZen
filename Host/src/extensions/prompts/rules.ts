// A rules file or a prompt as the user writes them in Markdown: sections under headings, each a
// list of items (a list entry or a line of prose). Items are compared by what they say, with the
// list marks, spaces and punctuation left out, so "默认简体中文……" and "- 默认简体中文……。" are one.

export interface RuleItem {
  /// The heading it is under, without its #; empty before the first.
  section: string;
  /// The line as written.
  line: string;
}

export type Alignment = 'same' | 'changed' | 'left' | 'right';

export interface AlignedItem {
  section: string;
  status: Alignment;
  left: string | null;
  right: string | null;
}

/// How alike two items must be to be one item written two ways.
const CHANGED = 0.5;
/// How alike two items must be to say the same thing twice.
const REPEATED = 0.85;
/// How long, in characters compared, an item within another must be to count as said twice.
const CONTAINED = 10;

export function ruleItems(text: string): RuleItem[] {
  const items: RuleItem[] = [];
  let section = '';
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || !line.trim()) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      section = heading[1]!.trim();
      continue;
    }
    items.push({ section, line: line.trim() });
  }
  return items;
}

/// What an item says, for comparing: no list mark, spaces or punctuation, Latin in lower case.
export function itemKey(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/// How alike two items are, 0 to 1: the share of two-character pieces they have in common.
export function likeness(a: string, b: string): number {
  const x = itemKey(a), y = itemKey(b);
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const pieces = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) pieces.set(x.slice(i, i + 2), (pieces.get(x.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const piece = y.slice(i, i + 2);
    const left = pieces.get(piece) ?? 0;
    if (left > 0) {
      shared += 1;
      pieces.set(piece, left - 1);
    }
  }
  return (2 * shared) / (x.length - 1 + y.length - 1);
}

/// Two rules files side by side, the left's order kept: each left item with the right item that
/// says the same or nearly (each right item used once), then what only the right has, under its
/// sections.
export function alignRules(left: string, right: string): AlignedItem[] {
  const a = ruleItems(left), b = ruleItems(right);
  const pairs: { i: number; j: number; score: number }[] = [];
  a.forEach((x, i) => b.forEach((y, j) => {
    const score = likeness(x.line, y.line);
    if (score >= CHANGED) pairs.push({ i, j, score });
  }));
  pairs.sort((p, q) => q.score - p.score);
  const match = new Map<number, { j: number; score: number }>();
  const taken = new Set<number>();
  for (const pair of pairs) {
    if (match.has(pair.i) || taken.has(pair.j)) continue;
    match.set(pair.i, pair);
    taken.add(pair.j);
  }
  const aligned: AlignedItem[] = a.map((item, i) => {
    const found = match.get(i);
    if (!found) return { section: item.section, status: 'left', left: item.line, right: null };
    return { section: item.section, status: found.score === 1 ? 'same' : 'changed', left: item.line, right: b[found.j]!.line };
  });
  b.forEach((item, j) => {
    if (!taken.has(j)) aligned.push({ section: item.section, status: 'right', left: null, right: item.line });
  });
  return aligned;
}

/// `items` added to `text`, each at the end of its section (headings compared by what they say),
/// a missing section added at the end; an item already there is left out.
export function withItems(text: string, items: RuleItem[]): string {
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  if (lines.length === 1 && !lines[0]) lines.length = 0;
  const present = new Set(ruleItems(text).map(item => itemKey(item.line)));
  for (const item of items) {
    if (present.has(itemKey(item.line))) continue;
    present.add(itemKey(item.line));
    const at = sectionEnd(lines, item.section);
    if (at === null) {
      if (lines.length) lines.push('');
      if (item.section) lines.push(`## ${item.section}`);
      lines.push(item.line);
    } else {
      lines.splice(at, 0, item.line);
    }
  }
  return `${lines.join('\n')}\n`;
}

/// Where a new item of the section goes: after its last line; null when the text has no such
/// section (the part before any heading always exists).
function sectionEnd(lines: string[], section: string): number | null {
  const key = itemKey(section);
  let start = key ? -1 : 0;
  if (key) {
    start = lines.findIndex(line => {
      const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
      return heading !== null && itemKey(heading[1]!) === key;
    });
    if (start < 0) return null;
    start += 1;
  }
  let end = start;
  for (let i = start; i < lines.length; i++) {
    if (/^\s{0,3}#{1,6}\s/.test(lines[i]!)) break;
    if (lines[i]!.trim()) end = i + 1;
  }
  return end;
}

/// Whether two items say the same thing: nearly the same words, or the one's words all within the
/// other's (a rule and its first half), when there are enough of them to mean something.
function saysTheSame(a: string, b: string): boolean {
  if (likeness(a, b) >= REPEATED) return true;
  const x = itemKey(a), y = itemKey(b);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= CONTAINED && long.includes(short);
}

/// The items of different parts that say the same thing: each by its part and its place there.
export function repeats(parts: { id: string; text: string }[]): { a: { part: string; line: string }; b: { part: string; line: string } }[] {
  const items = parts.flatMap(part => ruleItems(part.text).map(item => ({ part: part.id, line: item.line })));
  const found: { a: { part: string; line: string }; b: { part: string; line: string } }[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (items[i]!.part === items[j]!.part) continue;
      if (saysTheSame(items[i]!.line, items[j]!.line)) found.push({ a: items[i]!, b: items[j]! });
    }
  }
  return found;
}
