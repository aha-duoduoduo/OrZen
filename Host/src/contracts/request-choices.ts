import type { RequestChoice } from './records.ts';

/// An extension's request that grants or refuses, answered also where only allowing and denying
/// fit (the iPhone's Live Activity and its notifications' buttons): the button that refuses, and
/// the one that allows the least, by the ids UCU gives them (its requests document). UCU's access to
/// an app: `deny` and `allow_session`, leaving out the `_always` ones; its dangerous action: `cancel`
/// and `run`; its payment: `block` and `allow`; a system dialog's own: `cancel` and its one other
/// button, unless that takes the password. None for a request with no such pair: an extension's
/// question or proposal (`login`/`later`, `start`/`skip`), UCU's `ask_user`, a password.
export function quickChoices(choices: RequestChoice[]): { allow: string; deny: string } | null {
  const deny = choices.find(choice => DENY.has(choice.id));
  if (!deny) return null;
  const rest = choices.filter(choice => choice !== deny && !choice.password && !DENY.has(choice.id) && !choice.id.includes('always') && !choice.id.startsWith('deny'));
  const allow = rest.find(choice => ALLOW.has(choice.id)) ?? (rest.length === 1 ? rest[0] : undefined);
  return allow ? { allow: allow.id, deny: deny.id } : null;
}

const DENY = new Set(['deny', 'cancel', 'block']);
const ALLOW = new Set(['allow', 'allow_session', 'run']);
