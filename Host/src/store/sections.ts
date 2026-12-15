import type { SQLInputValue } from 'node:sqlite';
import type { Item, Turn } from '../contracts/records.ts';
import type { Section, SectionOutline } from '../contracts/sections.ts';
import { emptyShape, ESSENTIAL_KINDS, foldedShape, foundNothing, isExchange, isFinal, isSaid, startsSubagent, turnPart } from './section-shape.ts';

// Cuts each conversation into sections, at the start of a turn once a section is long enough, and
// keeps what each holds in the `sections` table. A turn longer than a section is cut where its
// agent says something. The table is an index: made from the turns and items, brought up to date
// when a section is asked for, and made again when it is missing, from another version of these
// rules or not readable.

/// How the rules here changed: sections cut by others are made again.
const VERSION = 1;
/// A section ends before the next turn once it has this many items or turns.
const ITEMS = 100;
const TURNS = 16;
/// The most changed items taken one by one: past it, the conversation is cut again, a slice at a
/// time.
const CHANGES = 2_000;
/// How many conversations' sections are kept read.
const READ = 16;

type Row = Record<string, unknown>;
export interface Sql {
  all(sql: string, values: SQLInputValue[]): Row[];
  run(sql: string, values: SQLInputValue[]): void;
  transaction(body: () => void): void;
}

interface Cut {
  version: number;
  epoch: string;
  /// The sequence number the sections are as of.
  seq: number;
  /// Cut only so far: what comes after this section is not yet looked at.
  partial?: boolean;
}

export interface SectionContent {
  start: number;
  seq: number;
  items: Item[];
  /// Items here that have steps of their own (a subagent's), which are asked for apart.
  inner: string[];
  turns: Turn[];
  /// For each turn cut into parts that has one here, its items elsewhere that every part needs; `of`,
  /// the turn one of no turn stands in.
  around: (Item & { of?: string })[];
}

const TOP = 'parent_id IS NULL AND deleted = 0';
const item = (row: Row): Item => ({ ...JSON.parse(String(row.data)), seq: Number(row.seq) } as Item);

export class SectionIndex {
  readonly #sql: Sql;
  readonly #pending = new Map<string, Promise<void>>();
  readonly #known = new Map<string, { cut: Cut | null; sections: Section[] }>();

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  /// The conversation's sections, as of `seq`, the Host's now; null when they have to be made first
  /// (`prepare`).
  outline(conversationId: string, seq: number, known?: { epoch: string; since: number }): SectionOutline | null {
    const cut = this.#update(conversationId, seq);
    if (!cut) return null;
    const sections = this.#sections(conversationId);
    if (known?.epoch !== cut.epoch) return { epoch: cut.epoch, seq, keep: 0, sections };
    const changed = sections.findIndex(section => section.seq > known.since);
    const keep = changed < 0 ? sections.length : changed;
    return { epoch: cut.epoch, seq, keep, sections: sections.slice(keep) };
  }

  /// Makes a conversation's sections, a slice at a time with other work let in between.
  prepare(conversationId: string, seq: () => number, pause: () => Promise<void>): Promise<void> {
    let running = this.#pending.get(conversationId);
    if (!running) {
      running = this.#prepare(conversationId, seq, pause).finally(() => this.#pending.delete(conversationId));
      this.#pending.set(conversationId, running);
    }
    return running;
  }

  async #prepare(conversationId: string, seq: () => number, pause: () => Promise<void>): Promise<void> {
    while (!this.#update(conversationId, seq())) {
      // Deleted while it was being cut.
      if (!this.#stands(conversationId)) return this.remove(conversationId);
      this.#write(conversationId, () => this.#advance(conversationId, seq()));
      await pause();
    }
  }

  #stands(conversationId: string): boolean {
    return this.#sql.all(`SELECT 1 FROM conversations WHERE id = ? AND json_extract(data, '$.deletedAt') IS NULL`, [conversationId]).length > 0;
  }

  remove(conversationId: string): void {
    this.#sql.run('DELETE FROM sections WHERE conversation_id = ?', [conversationId]);
    this.#known.delete(conversationId);
  }

  content(conversationId: string, start: number): SectionContent | null {
    const sections = this.#sections(conversationId);
    const index = sections.findIndex(section => section.start === start);
    const section = sections[index];
    if (!section) return null;
    const { items, turns } = this.#read(conversationId, sections, index);
    const here = new Set(items.map(entry => entry.id));
    const around = section.parts.flatMap(part => this.#around(conversationId, sections, index, part.turnId)).filter(entry => !here.has(entry.id));
    const inner = this.#sql.all(`SELECT DISTINCT parent_id AS id FROM items INDEXED BY items_parent
      WHERE parent_id IN (SELECT value FROM json_each(?)) AND deleted = 0`, [JSON.stringify([...here, ...around.map(entry => entry.id)])]).map(row => String(row.id));
    return { start, seq: section.seq, items, inner, turns: [...turns.values()], around };
  }

  /// The start of the section an item at this position, of this turn, is in.
  startOf(conversationId: string, position: number, turnId: string | null): number | null {
    const sections = this.#sections(conversationId);
    return sections[this.#home(sections, position, turnId)]?.start ?? null;
  }

  // MARK: Cutting

  /// What the table has of a conversation, read once; rows that cannot be read are as none.
  #of(conversationId: string): { cut: Cut | null; sections: Section[] } {
    let known = this.#known.get(conversationId);
    if (known) {
      this.#known.delete(conversationId);
    } else {
      known = { cut: null, sections: [] };
      try {
        for (const row of this.#sql.all('SELECT start, seq, data FROM sections WHERE conversation_id = ? ORDER BY start', [conversationId])) {
          const data = JSON.parse(String(row.data));
          if (Number(row.start) < 0) known.cut = data.version === VERSION ? data : null;
          else if (known.cut) known.sections.push({ ...data, start: Number(row.start), seq: Number(row.seq) });
        }
      } catch {
        known = { cut: null, sections: [] };
      }
      const oldest = this.#known.size >= READ ? this.#known.keys().next().value : undefined;
      if (oldest !== undefined) this.#known.delete(oldest);
    }
    this.#known.set(conversationId, known);
    return known;
  }

  #sections(conversationId: string): Section[] { return this.#of(conversationId).sections; }

  /// The table and what is known of it change together, or neither does.
  #write(conversationId: string, body: () => { cut: Cut; sections: Section[] }): void {
    this.#known.delete(conversationId);
    let after: { cut: Cut; sections: Section[] };
    this.#sql.transaction(() => { after = body(); });
    this.#known.set(conversationId, after!);
  }

  #saveCut(conversationId: string, cut: Cut): void {
    this.#sql.run('INSERT OR REPLACE INTO sections (conversation_id, start, seq, data) VALUES (?, -1, ?, ?)', [conversationId, cut.seq, JSON.stringify(cut)]);
  }

  #save(conversationId: string, { start, seq, ...data }: Section): void {
    this.#sql.run('INSERT OR REPLACE INTO sections (conversation_id, start, seq, data) VALUES (?, ?, ?, ?)', [conversationId, start, seq, JSON.stringify(data)]);
  }

  /// Takes in what changed since the sections were made; null when there is too much for at once.
  #update(conversationId: string, seq: number): Cut | null {
    const known = this.#of(conversationId), cut = known.cut;
    if (!cut || cut.partial) return null;
    if (cut.seq >= seq) return cut;
    let sections = [...known.sections];
    const items = this.#sql.all('SELECT id, kind, data, turn_id, parent_id, position, deleted, seq FROM items WHERE conversation_id = ? AND seq > ? LIMIT ?', [conversationId, cut.seq, CHANGES + 1]);
    const turns = this.#sql.all('SELECT id, seq FROM turns WHERE conversation_id = ? AND seq > ?', [conversationId, cut.seq]);
    if (items.length > CHANGES) {
      this.remove(conversationId);
      return null;
    }
    if (!items.length && !turns.length) return cut;
    const changed = new Map<number, number>();
    const touch = (index: number, at: number) => changed.set(index, Math.max(changed.get(index) ?? 0, at));
    const gone = new Set<number>();
    // Sections that show what changed in another part of their turn (`around`): read again by the
    // apps, though nothing the outline tells of them changed.
    const shown = new Map<number, number>();
    const called = new Map<string, Set<string>>();
    const tellParts = (index: number, turnId: string, at: number) => {
      let first = index;
      while (this.#continues(sections, first - 1, turnId)) first -= 1;
      for (; this.#continues(sections, first, turnId); first += 1) shown.set(first, Math.max(shown.get(first) ?? 0, at));
    };
    for (const row of items) {
      let position = Number(row.position), turnId = row.turn_id === null ? null : String(row.turn_id);
      // A step inside another is in that one's section.
      for (let parent = row.parent_id; parent !== null && parent !== undefined;) {
        const above = this.#sql.all('SELECT turn_id, parent_id, position FROM items WHERE id = ?', [String(parent)])[0];
        if (!above) break;
        [position, turnId, parent] = [Number(above.position), above.turn_id === null ? null : String(above.turn_id), above.parent_id];
      }
      const index = this.#home(sections, position, turnId);
      touch(index, Number(row.seq));
      if (row.parent_id === null && sections[index]?.parts.length) {
        const kind = String(row.kind);
        if (turnId === null) {
          for (const part of sections[index].parts) tellParts(index, part.turnId, Number(row.seq));
        } else if (this.#continues(sections, index, turnId)) {
          if (!called.has(turnId)) called.set(turnId, this.#called(turnId));
          if (ESSENTIAL_KINDS.includes(kind) || kind.startsWith('x.') || called.get(turnId)!.has(String(row.id))) tellParts(index, turnId, Number(row.seq));
          // A step asked about is counted apart, in the part it is in.
          if (kind === 'request') {
            for (const id of calledBy([item(row)])) {
              const at = this.#sql.all('SELECT position FROM items WHERE id = ?', [id])[0]?.position;
              if (at !== undefined) touch(this.#home(sections, Number(at), turnId), Number(row.seq));
            }
          }
        }
      }
      if (Number(row.deleted) && row.parent_id === null && sections[index]?.start === position && index > 0) gone.add(index);
    }
    for (const row of turns) {
      const first = this.#firstOf(String(row.id));
      if (first === null) continue;
      for (let index = this.#at(sections, first); index < sections.length; index += 1) {
        touch(index, Number(row.seq));
        if (!this.#continues(sections, index + 1, String(row.id))) break;
      }
    }
    const next: Cut = { ...cut, seq };
    this.#write(conversationId, () => {
      // A section whose first item was taken back goes on from the one before.
      if (gone.size) {
        // From the last: of several in a row, each goes into the one before it.
        for (const index of [...gone].sort((a, b) => b - a)) {
          touch(index - 1, changed.get(index)!);
          this.#sql.run('DELETE FROM sections WHERE conversation_id = ? AND start = ?', [conversationId, sections[index]!.start]);
        }
        for (const [index, at] of shown) if (!gone.has(index)) touch(index, at);
        shown.clear();
        const before = sections;
        sections = sections.filter((_, index) => !gone.has(index));
        const moved = new Map([...changed].filter(([index]) => !gone.has(index)).map(([index, at]) => [sections.indexOf(before[index]!), at]));
        changed.clear();
        for (const [index, at] of moved) changed.set(index, at);
      }
      const last = sections.length - 1;
      for (const [index, at] of shown) {
        if (changed.has(index) || index >= last) { touch(index, at); continue; }
        sections[index] = { ...sections[index]!, seq: Math.max(sections[index]!.seq, at) };
        this.#save(conversationId, sections[index]!);
      }
      for (const [index, at] of [...changed].sort((a, b) => a[0] - b[0])) {
        if (index >= last) continue;
        sections[index] = this.#measure(conversationId, sections, index, at);
        this.#save(conversationId, sections[index]!);
      }
      if (changed.has(last) || !sections.length) this.#extend(conversationId, sections, Math.max(last, 0), changed.get(last) ?? seq, Infinity);
      this.#saveCut(conversationId, next);
      return { cut: next, sections };
    });
    return next;
  }

  /// One slice of a conversation's first cutting, from where the last one ended.
  #advance(conversationId: string, seq: number): { cut: Cut; sections: Section[] } {
    const { cut, sections: made } = this.#of(conversationId);
    if (!cut) this.remove(conversationId);
    // Changes made while it is cut come after the sequence number it began at.
    const going: Cut = cut ?? { version: VERSION, epoch: crypto.randomUUID(), seq, partial: true };
    const sections = cut ? [...made] : [];
    const done = this.#extend(conversationId, sections, Math.max(0, sections.length - 1), 0, 1);
    const next: Cut = { version: going.version, epoch: going.epoch, seq: going.seq, ...(done ? {} : { partial: true }) };
    this.#saveCut(conversationId, next);
    return { cut: next, sections };
  }

  /// Cuts the last section into as many as it has come to hold, `most` of them at once; true when
  /// it got to the end.
  #extend(conversationId: string, sections: Section[], index: number, seq: number, most: number): boolean {
    for (let made = 0; made <= most; made += 1, index += 1) {
      const start = sections[index]?.start ?? this.#sql.all(`SELECT MIN(position) AS value FROM items WHERE conversation_id = ? AND ${TOP}`, [conversationId])[0]?.value;
      if (start === null || start === undefined) return true;
      sections[index] ??= blank(Number(start));
      sections.length = index + 1;
      const next = this.#boundary(conversationId, sections, index);
      if (next !== null) sections.push(blank(next));
      const section = this.#measure(conversationId, sections, index, seq);
      sections[index] = section;
      this.#save(conversationId, section);
      if (next === null) return true;
      if (made === most) this.#save(conversationId, blank(next));
    }
    return false;
  }

  /// Where the section at `index`, the last, ends: null while it goes on.
  #boundary(conversationId: string, sections: Section[], index: number): number | null {
    const start = sections[index]!.start;
    let after = start - 1, items = 0;
    const turns = new Set<string>();
    let turn: string | null = null;
    // Whether the turn read now has said its answer already: one cut off from it would be looked
    // for in its last part.
    let final = false;
    let plan = false;
    for (;;) {
      const rows = this.#sql.all(`SELECT data, seq FROM items WHERE conversation_id = ? AND position > ? AND ${TOP} ORDER BY position LIMIT 64`, [conversationId, after]).map(item);
      if (!rows.length) return null;
      for (const entry of rows) {
        after = entry.position;
        if (entry.turnId && entry.turnId !== turn && !turns.has(entry.turnId)) {
          const first = this.#firstOf(entry.turnId);
          if (first === entry.position) {
            if (items >= ITEMS || turns.size >= TURNS) return entry.position;
            final = false;
          } else if (entry.position === start) {
            final = sections.slice(0, index).some(section => section.parts.some(part => part.turnId === entry.turnId && part.final !== undefined));
          } else {
            // Of a turn before this section, come late.
            continue;
          }
          turns.add(entry.turnId);
          turn = entry.turnId;
          plan = false;
        } else if (items >= ITEMS && entry.turnId && entry.turnId === turn && entry.status !== 'running' && isSaid(entry) && !plan && (isFinal(entry) || !final)) {
          return entry.position;
        }
        if (isFinal(entry) && entry.turnId === turn) final = true;
        // A plan and the answer to it are read in order.
        if (entry.kind === 'plan') plan = true;
        if (entry.kind === 'request') plan = false;
        items += 1;
      }
    }
  }

  #measure(conversationId: string, sections: Section[], index: number, seq: number): Section {
    const { items, turns, late } = this.#read(conversationId, sections, index);
    const section = blank(sections[index]!.start);
    section.items = items.length;
    section.seq = Math.max(seq, ...items.map(entry => entry.seq), ...[...turns.values()].map(turn => turn.seq));
    const byTurn = new Map<string | null, Item[]>();
    for (const entry of items) {
      const held = byTurn.get(entry.turnId);
      if (held) held.push(entry); else byTurn.set(entry.turnId, [entry]);
    }
    let own: NonNullable<Section['own']> = { agent: null, model: null };
    for (const [turnId, held] of byTurn) {
      const turn = turnId ? turns.get(turnId) ?? null : null;
      if (!turnId) { section.shape.small += held.length; continue; }
      const begins = this.#firstOf(turnId) === held[0]!.position && !late.has(held[0]!.id);
      const ends = !this.#goesOn(conversationId, sections, index, turnId);
      if (begins) section.turns += 1;
      if (!turn?.reverted) section.agents += held.filter(startsSubagent).length;
      foldedShape(held, turn, begins, ends, section);
      if (!begins || !ends) {
        const work = held.find(entry => entry.kind !== 'user');
        const started = work && (begins || !this.#worked(turnId, held[0]!.position)) ? work.position : undefined;
        section.parts.push(turnPart(turnId, held, this.#called(turnId), started));
      }
      // Rewound, or a schedule's that found nothing new: folded, with no header.
      if (!turn || turn.reverted || foundNothing(turn)) continue;
      section.agent = turn.agent ?? section.agent;
      section.model = turn.model ?? section.model;
      if (!isExchange(turn)) own = { agent: turn.agent ?? own.agent, model: turn.model ?? own.model };
    }
    if (own.agent !== section.agent || own.model !== section.model) section.own = own;
    return section;
  }

  // MARK: What a section holds

  /// Whether the turn goes on in the section after `index`.
  #goesOn(conversationId: string, sections: Section[], index: number, turnId: string): boolean {
    const next = sections[index + 1];
    if (!next) return false;
    const row = this.#sql.all(`SELECT turn_id FROM items WHERE conversation_id = ? AND position >= ? AND ${TOP} ORDER BY position LIMIT 1`, [conversationId, next.start])[0];
    return row?.turn_id === turnId && this.#firstOf(turnId) !== next.start;
  }

  #read(conversationId: string, sections: Section[], index: number): { items: Item[]; turns: Map<string, Turn>; late: Set<string> } {
    const start = sections[index]!.start, end = sections[index + 1]?.start ?? Number.MAX_SAFE_INTEGER;
    const rows = this.#sql.all(`SELECT data, seq FROM items WHERE conversation_id = ? AND position >= ? AND position < ? AND ${TOP} ORDER BY position`,
      [conversationId, start, end]).map(item);
    const opens = rows[0]?.turnId;
    const items: Item[] = [];
    const own = new Map<string, boolean>();
    for (const entry of rows) {
      if (entry.turnId && !own.has(entry.turnId)) own.set(entry.turnId, entry.turnId === opens || (this.#firstOf(entry.turnId) ?? -1) >= start);
      if (!entry.turnId || own.get(entry.turnId)) items.push(entry);
    }
    const turns = new Map<string, Turn>();
    const late = new Set<string>();
    for (const [turnId, here] of own) {
      if (!here) continue;
      const turn = this.#sql.all('SELECT data, seq FROM turns WHERE id = ?', [turnId])[0];
      if (turn) turns.set(turnId, { ...JSON.parse(String(turn.data)), seq: Number(turn.seq) } as Turn);
      // What was noted of it after the next turn had begun.
      if (end !== Number.MAX_SAFE_INTEGER && !this.#goesOn(conversationId, sections, index, turnId)) {
        for (const row of this.#sql.all(`SELECT data, seq FROM items WHERE turn_id = ? AND position >= ? AND ${TOP} ORDER BY position`, [turnId, end])) {
          items.push(item(row));
          late.add(items.at(-1)!.id);
        }
      }
    }
    return { items, turns, late };
  }

  /// A long turn's items every part of it needs, the steps its requests are about, and what was noted
  /// in no turn while it ran; `index`, a section it is in.
  #around(conversationId: string, sections: Section[], index: number, turnId: string): (Item & { of?: string })[] {
    const kinds = ESSENTIAL_KINDS.map(() => '?').join(', ');
    const items = this.#sql.all(`SELECT data, seq FROM items WHERE turn_id = ? AND ${TOP} AND (kind IN (${kinds}) OR kind LIKE 'x.%') ORDER BY position`,
      [turnId, ...ESSENTIAL_KINDS]).map(item);
    const known = new Set(items.map(entry => entry.id));
    for (const id of calledBy(items)) {
      if (known.has(id)) continue;
      const row = this.#sql.all(`SELECT data, seq FROM items WHERE id = ? AND turn_id = ? AND ${TOP}`, [id, turnId])[0];
      if (row) items.push(item(row));
    }
    let last = index;
    while (this.#continues(sections, last + 1, turnId)) last += 1;
    const end = sections[last + 1]?.start ?? Number.MAX_SAFE_INTEGER;
    const first = this.#firstOf(turnId)!;
    const next = this.#sql.all(`SELECT turn_id, position FROM items WHERE conversation_id = ? AND position > ? AND position < ? AND turn_id != ? AND ${TOP} ORDER BY position`,
      [conversationId, Math.max(first, sections[last]!.start), end, turnId]).find(row => this.#firstOf(String(row.turn_id)) === Number(row.position))?.position;
    const noted = this.#sql.all(`SELECT data, seq FROM items WHERE conversation_id = ? AND position > ? AND position < ? AND turn_id IS NULL AND ${TOP} ORDER BY position`,
      [conversationId, first, Number(next ?? end)]).map(row => ({ ...item(row), of: turnId }));
    return [...items, ...noted];
  }

  #called(turnId: string): Set<string> {
    const requests = this.#sql.all(`SELECT data, seq FROM items WHERE turn_id = ? AND kind = 'request' AND ${TOP}`, [turnId]).map(item);
    return calledBy(requests);
  }

  #firstOf(turnId: string): number | null {
    const value = this.#sql.all(`SELECT MIN(position) AS value FROM items WHERE turn_id = ? AND ${TOP}`, [turnId])[0]?.value;
    return value === null || value === undefined ? null : Number(value);
  }

  /// Whether the turn's work had begun before `position`.
  #worked(turnId: string, position: number): boolean {
    return this.#sql.all(`SELECT 1 FROM items WHERE turn_id = ? AND position < ? AND kind != 'user' AND ${TOP} LIMIT 1`, [turnId, position]).length > 0;
  }

  /// The section a position falls in, whatever turn it is of.
  #at(sections: Section[], position: number): number {
    let low = 0, high = sections.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (sections[middle]!.start <= position) low = middle; else high = middle - 1;
    }
    return Math.max(0, low);
  }

  #continues(sections: Section[], index: number, turnId: string): boolean {
    return index >= 0 && index < sections.length && sections[index]!.parts.some(part => part.turnId === turnId);
  }

  /// The section an item is in: where it stands, or its turn's last one when the conversation had
  /// gone on to another turn.
  #home(sections: Section[], position: number, turnId: string | null): number {
    const at = this.#at(sections, position);
    if (!turnId || this.#continues(sections, at, turnId)) return at;
    const first = this.#firstOf(turnId);
    // Its turn begins here, or was taken back whole.
    if (first === null || first >= (sections[at]?.start ?? 0)) return at;
    let index = this.#at(sections, first);
    while (this.#continues(sections, index + 1, turnId)) index += 1;
    return index;
  }
}

function calledBy(items: Item[]): Set<string> {
  return new Set(items.flatMap(entry => entry.kind === 'request' && typeof entry.data.toolItemId === 'string' ? [entry.data.toolItemId] : []));
}

const blank = (start: number): Section =>
  ({ start, seq: 0, items: 0, turns: 0, agents: 0, agent: null, model: null, shape: emptyShape(), exchange: emptyShape(), parts: [] });
