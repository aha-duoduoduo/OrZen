import { basename } from 'node:path';
import type { HostApi, ItemDisplay } from '../../contracts/extensions.ts';
import type { Conversation, ConversationKind, ItemStatus, Turn } from '../../contracts/records.ts';
import { finalAnswer } from '../shared/conversations.ts';

// The two ends of an exchange and what each is told of the other.

const REPLY_LIMIT = 30_000;

/// A conversation as the other end knows it: here, or on another machine (`machine`, its Host's
/// id, and `machineName`).
export interface Party {
  id: string;
  title: string;
  cwd: string;
  kind: ConversationKind;
  machine?: string;
  machineName?: string;
}

/// On a turn, under the extension's name: a message to act on and answer, the answer to one, or a
/// notice that asks for nothing (a task's state). From another machine it says who sent it, which
/// is not here to read, and the key of the sender's line about it.
export interface Relayed {
  kind: 'message' | 'reply' | 'notice';
  from: string;
  machine?: string;
  party?: Party;
  key?: string;
  /// What it was meant for, when it went to the project's coordinator instead.
  meant?: string;
  /// An answer from a turn that went on with the work in the background: another comes once it is done.
  going?: true;
}

/// A sender waiting for a turn's answer, and the key of the line its conversation keeps for it.
export interface Ask {
  from: string;
  key: string;
  machine?: string;
  /// Where the message that joined the turn is in the conversation; none for the one it started with.
  at?: number;
  /// The conversation that has the line, when it handed its role to `from` since.
  line?: string;
}

export function party(conversation: Conversation): Party {
  return { id: conversation.id, title: conversation.title, cwd: conversation.cwd, kind: conversation.kind };
}

export function messageNote(from: Party): string {
  return `This message comes from the agent of ${describe(from)}, not from the user. Do what it asks in your own project. ` +
    'If you are in the middle of other work, answer it with conversation_reply once you have what it needs, then go on with your work. ' +
    'The final answer of this turn goes back to it by itself, and wakes it to read its whole context again, so end with what it needs to know. ' +
    'When you have nothing it needs (you only take note of it, will do as it says, or have only begun), call nothing_new and end the turn: no answer goes. What it asked, a task it gave or a result it waits for is always answered.';
}

/// `going`: it went on with the work in the background, and answers again once that is done.
export function replyNote(from: Party, going = false): string {
  return `This message is the answer of ${describe(from)} to what you sent it with conversation_send, not from the user. ` +
    (going
      ? 'It goes on with that work in the background, and its answer once that is done comes to you as another message. Go on with your work meanwhile.'
      : 'It waits for no answer: go on with your work, and send it another message only if it has more to do.');
}

/// Added for the one that took over the role of the conversation an answer was for.
export const HEIR_NOTE = 'The conversation whose role you took over sent that message; its answer comes to you.';

/// How the line ends of a message whose reader had nothing to say to it.
export const NO_ANSWER = '已读';

/// What the coordinator is told of a message meant for another conversation of its project.
export function redirectNote(meant: string): string {
  return `It was meant for ${meant} in your project; you coordinate the project, so it came to you. Do what it asks, or give it to the conversation whose role covers it.`;
}

export function noticeNote(from: Party): string {
  return `This message is a notice from the agent of ${describe(from)}, not from the user. It asks for no answer; act on it as it says, or take it into account and go on.`;
}

function describe(conversation: Party): string {
  return `conversation ${conversation.id} ("${conversation.title}") in ${conversation.cwd}${conversation.machineName ? ` on the machine ${conversation.machineName}` : ''}`;
}

export function settled(turn: Turn): ItemStatus {
  return turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'interrupted' : 'failed';
}

export function stateName(turn: Turn): string {
  return turn.status === 'completed' ? '已收到回答' : turn.status === 'interrupted' ? '已停止' : '没有完成';
}

/// A line in the sender's conversation that opens the other one. The apps show the other one's
/// name as it is now when they know it; `text` is the name it had then.
export function sentDisplay(target: Party, status: 'running' | 'done' | 'failed', title: string): ItemDisplay {
  const name = target.kind === 'project' ? `${basename(target.cwd)} · ${target.title}` : target.title;
  return {
    title, text: target.machineName ? `${target.machineName} · ${name}` : name, status, conversation: target.id,
    ...(target.machine ? { machine: target.machine } : {})
  };
}

export function replyText(host: HostApi, turn: Turn): string {
  if (turn.status !== 'completed') return `这一轮没有完成：${turn.failure?.message ?? turn.status}`;
  return limited(finalAnswer(host, turn.id) || '（没有回答）');
}

/// An answer as it goes to the other end: whole, or its first `REPLY_LIMIT` characters with a line
/// saying it was cut and where, so a script cut short is not taken for a whole one.
export function limited(text: string): string {
  if (text.length <= REPLY_LIMIT) return text;
  return `${text.slice(0, REPLY_LIMIT)}\n\n（这段回答有 ${text.length} 字，超过了 ${REPLY_LIMIT} 字的上限，只送到前 ${REPLY_LIMIT} 字，后面的没有送到。要后面的部分，请对方分段再发。）`;
}

/// What the agent that answers is told of an answer over the limit; empty when it went whole.
export function cutNote(text: string): string {
  if (text.length <= REPLY_LIMIT) return '';
  return ` It was cut: only its first ${REPLY_LIMIT} of ${text.length} characters went, ending with "${text.slice(REPLY_LIMIT - 40, REPLY_LIMIT)}", with a line saying so. ` +
    `Send the rest with another conversation_reply, in parts of at most ${REPLY_LIMIT} characters.`;
}

export function pairKey(one: string, other: string): string {
  return `messages:${[one, other].sort().join(':')}`;
}

/// The senders a turn answered already with `conversation_reply`, by the keys of their lines.
export function answeredKey(turnId: string): string {
  return `answered:${turnId}`;
}

export function withFiles(count: number): string {
  return count ? `, with ${count === 1 ? 'the file' : `${count} files`} kept there as attachments` : '';
}

export function answerText(notice: boolean): string {
  return notice ? 'No answer comes back.' : 'Its answer will come to you as a message; do not wait for it.';
}

export function olderText(machine: string): string {
  return `The Host on ${machine} is older than files between conversations, so nothing was sent. Send it without files, or once that Host is updated.`;
}

export function deliveryText(delivery: string): string {
  return delivery === 'compacting' ? 'Its context is compacted first, in a turn of its own; then it takes the message.'
    : delivery === 'queued' ? 'Its agent cannot take a message while it runs, so the message waits for its turn to end.'
    : delivery === 'steered' ? 'It was running, and the message joined its turn.' : 'It has started on the message.';
}
