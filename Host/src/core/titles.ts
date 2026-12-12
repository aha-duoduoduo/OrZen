import { withoutImagePaths } from '../contracts/media-types.ts';

// The title a conversation has until it is given one.

const TITLE_LENGTH = 60;
/// Claude Code's errors as it gave them for answers (2.1.x), as the titles extension cut them to a
/// title: its first line, without the trailing full stop, at most 60 characters.
export const AGENT_ERRORS = [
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
