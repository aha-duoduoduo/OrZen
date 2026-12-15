import { withoutImagePaths } from '../contracts/media-types.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import * as transitions from './transitions/index.ts';

// The title a conversation has until it is given one.

const TITLE_LENGTH = 60;
/// Claude Code's errors as it gave them for answers (2.1.x), as the titles extension cut them to a
/// title: its first line, without the trailing full stop, at most 60 characters.
const AGENT_ERRORS = [
  /· Please run \/login$/, /^API Error\b/, /^There's an issue with the selected model/,
  /^Claude AI usage limit reached/, /^You've hit your .*limit/, /^Credit balance is too low/, /^Prompt is too long$/
];

/// The first line of the first message, cut with an ellipsis when long. A message with no text
/// leaves the title empty, for each app to name in its own language.
function firstLine(text: string): string {
  return (text.trim().split('\n').find(part => part.trim()) ?? '').trim();
}

export function titleFrom(text: string): string {
  const line = firstLine(withoutImagePaths(text));
  const characters = [...line];
  if (characters.length <= TITLE_LENGTH) return line;
  // Cut where it falls, but no mark or space is left hanging before the ellipsis.
  return characters.slice(0, TITLE_LENGTH - 1).join('').replace(/[\s,，。.、;；:：!！?？)）(（]+$/u, '') + '…';
}

/// Titles a model "wrote" that were its error, from before such an answer counted as a failure
/// (2026-12-04): each goes back to the one cut from the first message. None are made since, so
/// only the first start finds any; looking takes some 20 ms for 536 conversations.
export function restoreErrorTitles(store: Store, write: <T>(body: (tx: Writer) => T) => T): void {
  const errors = [...store.conversationCatalog()]
    .filter(outline => outline.titleSource === 'generated' && AGENT_ERRORS.some(error => error.test(outline.title)));
  if (!errors.length) return;
  write(tx => {
    for (const outline of errors) transitions.updateConversation(tx, outline.id, { title: titleFrom(outline.firstMessage ?? ''), titleSource: 'auto' });
  });
}
