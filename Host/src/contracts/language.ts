import { ENGLISH, ENGLISH_PATTERNS } from './english.ts';

/// The title of an imported conversation that had none.
export const IMPORTED_TITLE = '导入的对话';

/// Chinese with a name set into it: the space written beside the name stays only where the name
/// meets Chinese with a Latin letter or a digit (“Studio 上的”, “测试机上的”).
export function spacedName(text: string): string {
  return text.replace(/(\p{Script=Han}) (?=\p{Script=Han})/gu, '$1');
}

/// The language a connection's app shows: `hello.language`. The Host's own words are Chinese; an
/// app that says nothing (one older than this) gets them as they are.
export type Language = 'zh' | 'en';

export function languageOf(value: unknown): Language {
  return typeof value === 'string' && /^en\b/i.test(value) ? 'en' : 'zh';
}

/// The items the Host itself words; the rest (what the user, the agent, its commands and tools
/// said) goes out as it is.
const HOST_ITEMS = new Set(['notice', 'request', 'compaction']);

const HAN = /[\u4e00-\u9fff]/;

interface Pattern { match: RegExp; english: string; strict: boolean }

const PATTERNS: Pattern[] = ENGLISH_PATTERNS.map(([chinese, english, strict]) => ({ match: patternOf(chinese), english, strict: strict === true }));

/// A message as a connection in `language` gets it: a new value, the one given untouched for Chinese.
export function localize<T>(message: T, language: Language): T {
  if (language === 'zh') return message;
  if ((message as { type?: unknown })?.type === 'delta') return message;
  return walk(message) as T;
}

function walk(value: unknown): unknown {
  if (typeof value === 'string') return translate(value) ?? value;
  if (Array.isArray(value)) return value.map(walk);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  // A conversation's record: its title, preview and alert are the user's and the agent's, but for
  // the title the Host gives an imported conversation that had none.
  if ('titleSource' in record) return record.title === IMPORTED_TITLE ? { ...record, title: ENGLISH[IMPORTED_TITLE] ?? record.title } : value;
  // An item: only those the Host words.
  if (typeof record.kind === 'string' && 'conversationId' in record && 'data' in record
    && !HOST_ITEMS.has(record.kind) && !record.kind.startsWith('x.')) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    // A question's choices are answered by their words, which the asker reads back as it gave them.
    if (key === 'options' && 'question' in record) copy[key] = walkOptions(entry);
    else copy[key] = walk(entry);
  }
  return copy;
}

function walkOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map(option => {
    if (!option || typeof option !== 'object') return option;
    const { label, ...rest } = option as Record<string, unknown>;
    return { label, ...(walk(rest) as Record<string, unknown>) };
  });
}

/// The English for a whole string of the Host's, or null when it has none.
export function translate(text: string): string | null {
  if (!text || !HAN.test(text)) return null;
  const exact = ENGLISH[text];
  if (exact !== undefined) return exact;
  // A list joined the Chinese way, when every part of it has English: before the patterns,
  // whose open first part would take in all but the last.
  for (const separator of ['，', '、']) {
    if (!text.includes(separator)) continue;
    // A part with no Chinese in it, a size or a name, goes as it is.
    const parts = text.split(separator).map(part => translate(part) ?? (HAN.test(part) ? null : part));
    if (parts.every(part => part !== null)) return parts.join(', ');
  }
  for (const { match, english, strict } of PATTERNS) {
    const found = match.exec(text);
    if (!found) continue;
    const said = found.slice(1).map(part => (part ? translate(part) : ''));
    if (strict && said.some((part, index) => part === null && HAN.test(found[index + 1]!))) continue;
    const parts = said.map((part, index) => part ?? listed(found[index + 1]!));
    let next = 0;
    // One of a thing is said in the singular: “1 file”, not “1 files”; “1 background command”.
    return english.replace(/\{(\d*)\}( (?:[a-z]+ )?[a-z]+s\b)?/g, (_whole, index: string, noun: string | undefined) => {
      const part = parts[index ? Number(index) - 1 : next++] ?? '';
      return part + (noun && part === '1' ? noun.replace(/(ss|sh|ch|x)es$|s$/, '$1') : noun ?? '');
    });
  }
  return null;
}

/// A part of a pattern that has no English of its own: a list in it is still joined the English way.
function listed(part: string): string {
  return part.includes('、') ? part.split('、').map(entry => translate(entry) ?? entry).join(', ') : part;
}

function patternOf(chinese: string): RegExp {
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = chinese.split(/(\{\??\})/).map(part => (part === '{}' ? '(.+?)' : part === '{?}' ? '(.*?)' : escape(part))).join('');
  return new RegExp(`^${source}$`, 's');
}
