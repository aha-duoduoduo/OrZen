import { HostError } from '../contracts/errors.ts';
import type { Section, SectionOutline, Shape } from '../contracts/sections.ts';
import type { SectionContent } from '../store/sections.ts';
import type { Store } from '../store/store.ts';
import { wireItem, type WireItem } from './wire.ts';

// What an app that holds only part of a conversation asks for: its outline, the sections near the
// screen, where words occur, its subagents, the user's messages. Cutting and where things are kept
// is the store's (`store/sections.ts`).

/// The most sections given at once.
const MOST = 24;
/// The least a conversation opens with: enough for a screen at its foot.
const FIRST_ITEMS = 80;

const pause = () => new Promise<void>(resolve => setImmediate(resolve));

export interface Known { epoch: string; since: number }

/// What an app has of the outline; null when it does not ask for one.
export function knownOutline(value: unknown): Known | null {
  if (!value || typeof value !== 'object') return null;
  const { epoch, since } = value as Partial<Known>;
  return { epoch: typeof epoch === 'string' ? epoch : '', since: typeof since === 'number' ? since : 0 };
}

export async function outline(store: Store, id: string, known?: Known): Promise<SectionOutline> {
  for (;;) {
    const found = store.sections.outline(id, store.seq, known);
    if (found) return found;
    // Deleted while it was being cut.
    const conversation = store.conversation(id);
    if (!conversation || conversation.deletedAt) throw new HostError('not_found', '对话不存在');
    await store.sections.prepare(id, () => store.seq, pause);
  }
}

/// As it goes to the apps: a shape as its numbers in order, what is nothing left out. A conversation
/// of a hundred thousand items has a thousand of these.
export function wireOutline({ sections, ...rest }: SectionOutline) {
  const numbers = (shape: Shape) => {
    const values = Object.values(shape) as number[];
    const last = values.findLastIndex(value => value > 0);
    return last < 0 ? undefined : values.slice(0, last + 1);
  };
  return {
    ...rest, sections: sections.map(({ shape, exchange, parts, agents, agent, model, ...section }) => ({
      ...section, shape: numbers(shape), exchange: numbers(exchange), ...(agents ? { agents } : {}), ...(agent ? { agent } : {}), ...(model ? { model } : {}),
      ...(parts.length ? { parts: parts.map(({ opened, ...part }) => ({ ...part, opened: numbers(opened) })) } : {})
    }))
  };
}

/// `inner`: it has steps of its own, which are asked for when it is opened (`conversation.inner`).
const wired = (content: SectionContent) => {
  const inner = new Set(content.inner);
  const wire = (item: Parameters<typeof wireItem>[0]): WireItem & { inner?: true } => inner.has(item.id) ? { ...wireItem(item), inner: true } : wireItem(item);
  return { start: content.start, seq: content.seq, items: content.items.map(wire), turns: content.turns, around: content.around.map(wire) };
};

/// The sections a conversation opens with: the last two, and more before them while they hold less
/// than a screen.
export function lastSections(store: Store, id: string, outline: Section[]) {
  let first = outline.length, items = 0;
  while (first > 0 && (items < FIRST_ITEMS || outline.length - first < 2)) {
    first -= 1;
    items += outline[first]!.items;
  }
  return outline.slice(first).flatMap(section => store.sections.content(id, section.start) ?? []).map(wired);
}

/// Without marks that Markdown does not show, spaces, case and width: words the app finds in what
/// it draws are in here, and at times others it then does not find.
function bare(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s*_~`#>|[\]()!\\<]/g, '');
}

const unlinked = (text: string): string =>
  text.replace(/\]\([^)\s]*(?:\s+"[^"]*")?\)/g, ']').replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" })[name]!);

function holds(text: string, words: string, query: string): boolean {
  return words ? bare(text).includes(words) || bare(unlinked(text)).includes(words) : text.includes(query);
}

/// Starts of the sections some stretch of which is so, in order; other work runs between sections.
async function sectionsWhere(store: Store, id: string, test: (from: number, to: number) => boolean): Promise<number[]> {
  const { sections } = await outline(store, id);
  const found: number[] = [];
  for (const [index, section] of sections.entries()) {
    if (test(section.start, sections[index + 1]?.start ?? Number.MAX_SAFE_INTEGER)) found.push(section.start);
    await pause();
  }
  return found;
}

/// Those that may hold these words.
async function find(store: Store, id: string, query: string): Promise<number[]> {
  const words = bare(query);
  return sectionsWhere(store, id, (from, to) => store.words(id, from, to).some(text => holds(text, words, query)));
}

/// What an answer shows in place by its name or as Markdown does (`MediaKind` in the app), and others
/// the app then does not.
const MEDIA = /!\[|\.(?:png|jpe?g|gif|webp|heic|bmp|tiff?|svg|mp4|mov|m4v|pdf)\b/i;

const id = (value: unknown, name = 'id'): string => {
  if (typeof value !== 'string' || !value) throw new HostError('invalid', `缺少参数 ${name}`);
  return value;
};

export function sectionMethods(store: Store) {
  const present = (value: unknown) => {
    const found = id(value);
    if (!store.conversation(found)) throw new HostError('not_found', '对话不存在');
    return found;
  };
  return {
    'conversation.outline': async (params: Record<string, unknown>) => wireOutline(await outline(store, present(params.id), knownOutline(params.known) ?? undefined)),

    /// `starts`: those that are no longer where a section starts are left out.
    'conversation.sections': async (params: Record<string, unknown>) => {
      const conversation = present(params.id);
      const starts = Array.isArray(params.starts) ? params.starts.filter((start): start is number => typeof start === 'number').slice(0, MOST) : [];
      const { epoch, seq } = await outline(store, conversation);
      return { epoch, seq, sections: starts.flatMap(start => store.sections.content(conversation, start) ?? []).map(wired) };
    },

    'conversation.find': async (params: Record<string, unknown>) => ({ starts: await find(store, present(params.id), id(params.text, 'text')) }),

    /// Those that may show pictures, videos or PDFs: with files in a message, or named in an answer.
    'conversation.media': async (params: Record<string, unknown>) => {
      const conversation = present(params.id);
      return { starts: await sectionsWhere(store, conversation, (from, to) =>
        store.hasAttachments(conversation, from, to) || store.words(conversation, from, to).some(text => MEDIA.test(text))) };
    },

    /// The section a turn begins in, or an item is in; with `after`, the first turn that ended after
    /// that and by `until`.
    'conversation.place': async (params: Record<string, unknown>) => {
      const conversation = present(params.id);
      await outline(store, conversation);
      const turn = typeof params.after === 'string' ? store.firstEnded(conversation, params.after, id(params.until, 'until')) : params.turnId;
      const item = typeof params.itemId === 'string' ? store.item(params.itemId) : store.firstItem(id(turn, 'turnId'));
      if (!item || item.conversationId !== conversation) throw new HostError('not_found', '条目不存在');
      return { start: store.sections.startOf(conversation, item.position, item.turnId), position: item.position, turnId: item.turnId };
    },

    'conversation.subagents': (params: Record<string, unknown>) => ({
      agents: store.subagents(present(params.id)).map(({ item, said }) => ({ item: wireItem(item), said: said && wireItem(said) }))
    }),

    'conversation.inner': (params: Record<string, unknown>) => ({ items: store.innerItems(id(params.itemId, 'itemId')).map(wireItem) }),

    'conversation.prompts': (params: Record<string, unknown>) => {
      const conversation = present(params.id);
      const before = typeof params.before === 'number' ? params.before : Number.MAX_SAFE_INTEGER;
      const found = store.prompts(conversation, before, Math.min(typeof params.limit === 'number' ? params.limit : 100, 400), params.typed === true);
      return { prompts: found.map(({ item, answer }) => ({ id: item.id, turnId: item.turnId, position: item.position, text: String(item.data.text), answer })) };
    }
  };
}

/// Makes the sections of conversations that have none, the latest used first, with rests between:
/// after an update, so that opening one does not wait for it.
export async function prepareSections(store: Store, stopped: () => boolean): Promise<void> {
  const rest = () => new Promise<void>(resolve => { setTimeout(resolve, 20).unref(); });
  for (const conversation of store.conversations()) {
    if (stopped()) return;
    if (store.sections.outline(conversation.id, store.seq)) continue;
    await store.sections.prepare(conversation.id, () => store.seq, rest);
  }
}
