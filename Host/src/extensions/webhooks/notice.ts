import type { Conversation, Failure, Item, MachineRequest } from '../../contracts/records.ts';
import { translate, type Language } from '../../contracts/language.ts';
import { plain } from './plain.ts';

/// What a notification on the phone says. Whether the event is worth one, the service it goes to
/// decides. The Mac's say the same (`OrZenKit/Sources/OrZenKit/Attention.swift`).
export interface Notice {
  title: string;
  subtitle: string;
  body: string;
}

export type Texts = Record<Language, Notice>;

/// The most of an agent's message for the user a notification carries.
const ALERT_LENGTH = 600;
const PREVIEW_LENGTH = 200;

const WORDS = {
  zh: {
    untitled: '新对话', chat: (host: string) => `聊天 · ${host}`, done: '已完成', limit: '额度已用完', resumes: '额度已用完，恢复后会自动继续',
    failed: (why: string) => why ? `运行失败\n${why}` : '运行失败，原因不明',
    asks: { question: '等待你的回答', plan: '计划等待确认', other: '需要你的确认' },
    asksFrom: {
      question: (from: string) => `子代理“${from}”在等你的回答`, plan: (from: string) => `子代理“${from}”的计划等待确认`, other: (from: string) => `子代理“${from}”需要你的确认`
    }
  },
  en: {
    untitled: 'New Conversation', chat: (host: string) => `Chat · ${host}`, done: 'Done', limit: 'Usage limit reached',
    resumes: 'Usage limit reached; continues automatically when it resets',
    failed: (why: string) => why ? `Failed\n${why}` : 'Failed for an unknown reason',
    asks: { question: 'Waiting for your answer', plan: 'Plan waiting for approval', other: 'Needs your approval' },
    asksFrom: {
      question: (from: string) => `Subagent “${from}” is waiting for your answer`, plan: (from: string) => `Subagent “${from}” has a plan waiting for approval`,
      other: (from: string) => `Subagent “${from}” needs your approval`
    }
  }
};

const each = (say: (language: Language) => Notice): Texts => ({ zh: say('zh'), en: say('en') });
const own = (text: string, language: Language) => language === 'en' ? translate(text) ?? text : text;

function heading(conversation: Conversation, project: string | null, host: string, language: Language): Pick<Notice, 'title' | 'subtitle'> {
  return { title: conversation.title || WORDS[language].untitled, subtitle: project ? `${project} · ${host}` : WORDS[language].chat(host) };
}

/// What waits, a sentence for each kind, and on its own line what about: the question asked, or
/// the tool asking leave. Kept apart rather than joined with a colon, as what a request is about
/// often has one of its own. A request passed up from a subagent names the subagent. One of the
/// machine's own has no conversation: the machine is its title.
export function requestTexts(item: Pick<Item | MachineRequest, 'data'>, conversation: Conversation | null, project: string | null, host: string): Texts {
  const data = item.data as Record<string, unknown>;
  const kind = data.request === 'question' || data.request === 'plan' ? data.request : 'other';
  const from = (data.forwardedFrom as { title?: string } | undefined)?.title;
  return each(language => {
    const words = WORDS[language];
    const asked = from ? words.asksFrom[kind](from) : words.asks[kind];
    const about = kind === 'question' ? plain(question(data)) : kind === 'plan' ? '' : own(String(data.title ?? data.tool ?? ''), language);
    return {
      ...conversation ? heading(conversation, project, host, language) : { title: host, subtitle: '' },
      body: about ? `${asked}\n${about}` : asked
    };
  });
}

function question(data: Record<string, unknown>): string {
  const questions = Array.isArray(data.questions) ? data.questions as { question?: string }[] : [];
  return String(questions[0]?.question ?? '');
}

export function noticeTexts(notice: { title: string; body?: string }, conversation: Conversation, project: string | null, host: string): Texts {
  return each(language => ({
    ...heading(conversation, project, host, language), body: [notice.title, notice.body ?? ''].filter(Boolean).map(text => own(text, language)).join('\n')
  }));
}

export function endedTexts(failure: Failure | null, resumes: boolean, conversation: Conversation, project: string | null, host: string): Texts {
  // What the agent wrote for the user is the whole of it; the turn's answer went to another
  // conversation. Cut to what a notification holds once its marks are out, never inside one.
  const alert = conversation.lastTurnAlert;
  const { preview } = conversation;
  const said = alert ? plain(alert).slice(0, ALERT_LENGTH) : plain(preview, { cut: preview.length >= PREVIEW_LENGTH });
  return each(language => {
    const words = WORDS[language];
    return {
      ...heading(conversation, project, host, language),
      body: !failure ? said || words.done
        : failure.class === 'usage_limit' ? (resumes ? words.resumes : words.limit)
        : words.failed(own(failure.message, language))
    };
  });
}
