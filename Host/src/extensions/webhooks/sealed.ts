import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { Language } from '../../contracts/language.ts';
import { plain } from './plain.ts';
import type { LiveItem } from './live.ts';
import type { Notice } from './notice.ts';

/// What a phone shows of an event, sealed so that only that phone can read it: the push service and
/// Apple pass it on. The phone opens it in `OrZenKit/Sources/OrZenKit/PushSeal.swift`; the two
/// agree on `Host/protocol/fixtures/push-seal.json`.

/// A phone told over `webhooks.follow`. `seal`: the key it made for this machine alone; without one
/// (an older app) nothing readable goes to it.
export interface Phone {
  key: string;
  seal?: string;
  language?: Language;
}

/// Apple takes 4096 bytes a push. These leave room for the rest of it at its largest: a notice with
/// twenty requests settled, a Live Activity of four requests. The service's tests hold it to them.
const NOTICE_BYTES = 2000;
const LIVE_BYTES = 330;

/// AES-256-GCM over `text`, `bound` with it: names what it is about (the machine, the conversation,
/// the request and its answers), so it opens beside nothing else. `1`, the format, then base64 of the
/// nonce, the text sealed and its tag.
export function seal(key: string, bound: string[], text: string, nonce = randomBytes(12)): string {
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  cipher.setAAD(Buffer.from(['orzen-push-seal/1', ...bound].join('\n')));
  return '1' + Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

const size = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

/// As much of `text` as takes `bytes` in JSON, no character cut in two: half of one does not parse
/// on the phone.
export function clip(text: string, bytes: number): string {
  if (size(text) <= bytes && text.isWellFormed()) return text;
  let kept = '';
  let left = bytes;
  for (const character of text) {
    if (!character.isWellFormed()) continue;
    left -= size(character);
    if (left < 0) break;
    kept += character;
  }
  return kept;
}

export interface About { host: string; conversation: string; kind: string; request: string }

export function sealedNotice(seals: string, about: About, notice: Notice): string {
  const title = clip(notice.title, 240);
  const subtitle = clip(notice.subtitle, 240);
  const room = NOTICE_BYTES - Buffer.byteLength(JSON.stringify({ title, subtitle, body: '' }));
  return seal(seals, ['notice', about.host, about.conversation, about.kind, about.request], JSON.stringify({ title, subtitle, body: clip(notice.body, room) }));
}

/// A project's name on the phone's disk, where the app keeps its icon (`LiveIcons`).
const iconOf = (host: string, path: string) => createHash('sha256').update(`${host}|${path}`).digest('hex').slice(0, 24);

/// The Live Activity's items for each phone. An item that says what it said keeps its sealed text:
/// sealed anew it would read as a change, and be pushed.
export class LiveSealer {
  #kept = new Map<string, string>();

  seal(host: string, items: LiveItem[], phones: Phone[]): Record<string, string[]> {
    const used = new Map<string, string>();
    const sealed = Object.fromEntries(phones.flatMap(({ key, seal: seals, language = 'zh' }) => seals ? [[key, items.map(item => {
      const request = item.requests?.[0];
      const bound = ['live', host, item.id, ...request ? [request.id, request.conversation, request.kind, request.decisions.join(',')] : ['', '', '', '']];
      const text = liveText(host, item, language);
      const name = [seals, ...bound, text].join('\n');
      const made = this.#kept.get(name) ?? used.get(name) ?? seal(seals, bound, text);
      used.set(name, made);
      return made;
    })]] : []));
    this.#kept = used;
    return sealed;
  }
}

function liveText(host: string, item: LiveItem, language: Language): string {
  const request = item.requests?.[0];
  const from = request && request.title !== item.title ? request.title : '';
  const told = (title: number, asker: number, detail: string) => JSON.stringify({
    title: clip(item.title, title),
    ...item.agents.length ? { agents: counted(item.agents) } : {},
    ...item.project ? { icon: iconOf(host, item.project) } : {},
    ...from ? { from: clip(from, asker) } : {},
    ...request?.action ? { action: request.action } : {},
    ...request ? { detail } : {}
  });
  const detail = !request ? '' : request.kind === 'question' ? plain(request.summary).replaceAll('\n', ' ') : language === 'en' && request.english || request.summary;
  const short = [...detail].slice(0, 120).join('');
  const whole = told(120, 90, short);
  if (Buffer.byteLength(whole) <= LIVE_BYTES) return whole;
  return told(60, 45, clip(short, LIVE_BYTES - Buffer.byteLength(told(60, 45, ''))));
}

/// `claude 3`: which agents work in a project and how many conversations each has, twelve at most.
function counted(agents: string[]): string[] {
  const counts = new Map<string, number>();
  for (const agent of agents.slice(0, 12)) counts.set(agent, (counts.get(agent) ?? 0) + 1);
  return [...counts].map(([agent, count]) => `${agent} ${count}`);
}

/// A project as the push service tells them apart, saying nothing of its folder.
export const projectId = (salt: string, path: string) => createHmac('sha256', salt).update(path).digest('base64url').slice(0, 16);
