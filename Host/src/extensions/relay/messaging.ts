import { randomUUID } from 'node:crypto';
import { allModels } from '../../contracts/agents.ts';
import type { HostApi, NewConversation } from '../../contracts/extensions.ts';
import type { MachineInfo } from '../../contracts/machines.ts';
import type { Conversation, ItemStatus, Turn } from '../../contracts/records.ts';
import { errorText } from '../../contracts/errors.ts';
import { finalAnswer, inheritedPermission, toGoOn } from '../shared/conversations.ts';
import { optional } from '../../contracts/extensions.ts';
import { folderPath } from '../shared/files.ts';
import { find, findAway, type Names, projectFolder, resolveAway, standing } from './directory.ts';
import { answeredIn, asksOf, bySender, carried, carry, forgetAnswered, heirOf, nothingFor, recordAnswered, takesCarried, turnAnswer, workSince } from './answers.ts';
import { Held, type Word } from './held.ts';
import { discard, fetchFiles, keepHere, named, olderHost, type File, type OfferedFile, Offers } from './files.ts';
import { flush, reply } from './outbox.ts';
import { modelChoices, modelOf, same, startingEffort } from './settings.ts';
import {
  answerText, cutNote, deliveryText, HEIR_NOTE, limited, messageNote, NO_ANSWER, noticeNote, olderText, pairKey, party,
  redirectNote, replyNote, sentDisplay, settled, stateName, withFiles, type Ask, type Party, type Relayed
} from './parties.ts';

// Messages between conversations, on this machine or another of the owner's: sending, answering at
// once, and the answer a turn sends back when it ends.

const READY_MS = 5_000;
/// A machine that restarted is connected again a moment after this one learns of it.
const BACK_MS = 30_000;

/// What one machine asks another to deliver: as `conversation_send` takes it, with who sends it
/// and the key of the sender's line about it.
export interface Delivery {
  text: string;
  to?: string | null;
  project?: string | null;
  title?: string | null;
  role?: string | null;
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  key: string;
  /// It only tells something: no answer goes back.
  notice?: true;
  /// Files it carries, which the receiving machine fetches under `filesKey` before it delivers it.
  files?: OfferedFile[];
  filesKey?: string;
  /// Receiver id (or null for a new conversation) the sender checked its message limit against.
  expectedReceiver?: string | null;
  from: Party & { agent: string; model?: string | null; effort?: string | null; permissionMode: string | null };
}

/// The answer for a sender on another machine, or only how the turn ended when it was stopped.
export interface Reply {
  to: string;
  key: string;
  text: string | null;
  status: ItemStatus;
  state: string;
  from: Party;
  /// Its agent had nothing to say to the message.
  nothing?: true;
  /// Which answer it is, with the text: a turn can answer one sender at once and again when it ends.
  answer?: string;
  files?: OfferedFile[];
  filesKey?: string;
}

export type Delivered =
  | (Party & { delivery: string; turnId: string; former: string | null; meant: string | null })
  | { recheck: string };

export interface MessagingOptions {
  names: Names;
  limit(): number;
  /// Gives a conversation started for a message its role, which names it.
  assignRole(conversationId: string, role: string): void;
  /// The coordinator of the project in `cwd`, which takes the work another project sends it.
  coordinatorOf(cwd: string): Conversation | null;
  /// What is said of a release whose tasks are all done; null while one is not.
  releaseDone(cwd: string, release: string): string | null;
}


/// A new conversation's settings: those asked for, checked against this machine's agents when
/// known, else the sender's agent, and its model on the sender's own agent; the effort asked for,
/// else `startingEffort`.
export async function inherited(host: HostApi, from: { agent: string; model?: string | null; permissionMode: string | null }, asked: { agent?: unknown; model?: unknown; effort?: unknown }) {
  const agents = (await host.agents()).filter(entry => entry.available);
  const wantedAgent = optional(asked.agent);
  const matched = wantedAgent
    ? agents.find(entry => same(entry.id, wantedAgent) || same(entry.name, wantedAgent))
    : agents.find(entry => entry.id === from.agent);
  if (wantedAgent && !matched) {
    const choices = agents.map(entry => `${entry.id} (${entry.name})`).join(', ');
    throw new Error(`No agent "${wantedAgent}" runs on this machine.${choices ? ` The agents: ${choices}.` : ''}`);
  }
  const agent = matched?.id ?? from.agent;
  const wantedModel = optional(asked.model);
  let model: string | null;
  if (wantedModel) {
    if (matched?.models.length) {
      const listed = allModels(matched).find(entry => same(entry.id, wantedModel) || same(entry.name, wantedModel));
      if (!listed) throw new Error(`${matched.name} has no model "${wantedModel}". Its models: ${modelChoices(matched)}.`);
      model = listed.id;
    } else {
      model = wantedModel;
    }
  } else {
    model = agent === from.agent ? from.model ?? null : null;
  }
  const wantedEffort = optional(asked.effort);
  let effort: string | null;
  if (wantedEffort) {
    const entry = modelOf(matched, model);
    if (entry) {
      const level = entry.efforts.find(candidate => same(candidate, wantedEffort));
      if (!level) {
        throw new Error(entry.efforts.length ? `${entry.name} takes the efforts ${entry.efforts.join(', ')}, not "${wantedEffort}".` : `${entry.name} takes no effort.`);
      }
      effort = level;
    } else {
      effort = wantedEffort;
    }
  } else {
    effort = await startingEffort(host, agent, model);
  }
  return { agent, model, effort, permissionMode: inheritedPermission(from, agent) };
}

/// How a sender's line ended, kept for it when the answer came before the line was written.
interface Settled { status: ItemStatus; display: ReturnType<typeof sentDisplay> }
const EARLY_MS = 60_000;
/// Conversations that had nothing to say to what this one sent, until its next turn says so.
const NOTHING = 'nothingFrom';
/// Begins the key of a notice to another machine: a Host before 0.1.12 takes it as a message and
/// sends its answer under that key, which wakes no one here.
const NOTICE_KEY = 'notice:';

export class Messaging {
  #host: HostApi;
  #options: MessagingOptions;
  /// Lines settled before the sender wrote them: a turn the message joined can end before
  /// `host.send` returns to the sender.
  #early = new Map<string, Settled>();
  /// Files offered to other machines while they fetch them.
  readonly offers = new Offers();
  #held: Held;

  constructor(host: HostApi, options: MessagingOptions) {
    this.#host = host;
    this.#held = new Held(host, (cwd, release) => options.releaseDone(cwd, release));
    this.#options = options;
  }

  /// Sends from `self` to a conversation here, or to a new one in `create`'s folder; a `notice`
  /// asks for no answer, and one an agent sent (`told`) counts as a message. `compact`: the target's context is compacted first, keeping what it says,
  /// and the message goes after that. Returns the conversation reached, how the message went in,
  /// and why the target was not compacted when it was asked to be and could not be.
  async send(self: Conversation, target: Conversation | null, text: string, options: { kind?: 'message' | 'notice'; create?: NewConversation; title?: string | null; role?: string | null; meant?: string; note?: string; told?: boolean; compact?: { keep: string | null }; attachmentIds?: string[] } = {}) {
    const host = this.#host;
    const kind = options.kind ?? 'message';
    const count = target ? (host.state.get<number>(pairKey(self.id, target.id)) ?? 0) + 1 : 1;
    const counts = kind === 'message' || options.told;
    if (counts && count > this.#options.limit()) {
      throw new Error(`These two conversations have used their ${this.#options.limit()} messages. Ask the user how to go on.`);
    }
    // Compacting is a turn of its own; the message goes behind it, not into it or the turn it follows.
    const compacted = target && options.compact
      ? await host.compact(target.id, { instructions: options.compact.keep, asAgent: self.id }).then(() => true, (error: unknown) => errorText(error))
      : false;
    // The key of the sender's line goes in with the message, so the turn it starts or joins knows
    // who waits from the moment it is in (`asksOf`).
    const key = randomUUID();
    const sent = await host.send({
      ...(compacted === true ? { delivery: 'queue' as const } : {}),
      requestId: `relay:${randomUUID()}`, text, asAgent: self.id, ...(options.attachmentIds?.length ? { attachmentIds: options.attachmentIds } : {}),
      context: [kind === 'notice' ? noticeNote(party(self)) : messageNote(party(self)), ...(options.meant ? [redirectNote(options.meant)] : []), ...(options.note ? [options.note] : [])],
      meta: { kind, from: self.id, key, ...(options.meant ? { meant: options.meant } : {}) } satisfies Relayed,
      ...(this.member(target, target?.cwd ?? (options.create?.kind === 'project' ? options.create.cwd ?? null : null)) ? { answersSender: true } : {}),
      ...(target ? { conversationId: target.id } : { create: options.create! })
    });
    if (!target && options.title && !options.role) host.setTitle(sent.conversationId, options.title);
    if (!target && options.role) this.#options.assignRole(sent.conversationId, options.role);
    const reached = host.read.requireConversation(sent.conversationId);
    if (counts) host.state.set(pairKey(self.id, reached.id), count);
    this.#writeLine(self, key, { conversationId: reached.id }, kind === 'notice'
      ? { status: 'completed', display: sentDisplay(party(reached), 'done', '已通知') }
      : null, party(reached));
    return { reached, delivery: compacted === true ? 'compacting' : sent.delivery, notCompacted: typeof compacted === 'string' ? compacted : null };
  }

  /// Tells a conversation something that asks for no answer: while `self` has a turn running, when
  /// that ends, with its answer if one goes there.
  async tell(self: Conversation, target: Conversation, word: Word): Promise<void> {
    this.#held.add(self.id, target.id, word);
    if (!this.#host.read.runningTurn(self.id)) this.#tellHeld(self);
  }

  /// Sends what was kept for conversations no answer went to, one notice each.
  #tellHeld(conversation: Conversation): void {
    for (const to of this.#held.recipients(conversation.id)) {
      const target = this.#host.read.conversation(to);
      void this.#held.give(conversation.id, to, async texts => {
        if (texts.length && target && !target.deletedAt) await this.send(conversation, target, texts.join('\n\n'), { kind: 'notice' });
      }).catch(error => this.#host.log('notice.failed', { conversationId: conversation.id, error: String(error) }));
    }
  }

  /// After a start: what the Host closed on before it was sent. A turn still to go on sends it at its end.
  tellLeft(conversation: Conversation): void {
    if (!this.#host.read.runningTurn(conversation.id) && !toGoOn(this.#host, conversation.id)) this.#tellHeld(conversation);
  }

  /// Whether `self` coordinates the project `target` is a conversation of, here.
  #leads(self: Conversation, target: Conversation | null): boolean {
    return Boolean(target && target.id !== self.id && target.cwd === self.cwd && standing(self)?.coordinator);
  }

  /// Whether the conversation (or one to be made in `cwd`) is a member of a project whose
  /// coordinator speaks to the user: its turns other conversations start answer them alone, and
  /// what it has for the user goes to the coordinator.
  member(conversation: Conversation | null, cwd: string | null): boolean {
    if (!cwd || (conversation && (conversation.kind !== 'project' || standing(conversation)?.coordinator))) return false;
    const coordinator = this.#options.coordinatorOf(cwd);
    return Boolean(coordinator && coordinator.id !== conversation?.id);
  }

  /// `conversation_send`.
  async sendTool(args: Record<string, unknown>, conversationId: string): Promise<{ text: string; isError?: boolean } | string> {
    const host = this.#host;
    const text = String(args.text ?? '').trim();
    if (!text) return { text: 'The message is empty.', isError: true };
    const self = host.read.requireConversation(conversationId);
    let files: File[];
    try {
      files = await named(self.cwd, args.files);
    } catch (error) {
      return { text: errorText(error), isError: true };
    }
    const wanted = optional(args.machine);
    const here = wanted !== null && (wanted === host.info.id || wanted.toLowerCase() === host.info.name.toLowerCase());
    if (wanted && !here) {
      const machine = host.machines.find(wanted);
      if (!machine) {
        const known = host.machines.list().map(entry => entry.name);
        return { text: `There is no machine named ${wanted}.${known.length ? ` The machines: ${known.join(', ')}.` : ''}`, isError: true };
      }
      return this.#sendAway(machine, self, args, text, files);
    }
    const name = optional(args.to) ?? optional(args.conversationId);
    const found = name ? find(host, this.#options.names, self.cwd, name) : null;
    if (found && 'error' in found) {
      if (!found.missing || here) return { text: found.error, isError: true };
      const away = await findAway(host, name!);
      if ('error' in away) return { text: away.error, isError: true };
      return this.#sendAway(away.machine, self, { ...args, to: away.id, conversationId: undefined }, text, files, { to: away.id, receiver: away.receiver, former: away.former });
    }
    let target = found?.conversation ?? null;
    if (!target && !optional(args.project)) return { text: 'Give `to`, the name or id of a conversation, or a project to start one in. project_conversations lists them.', isError: true };
    if (target?.id === self.id) return { text: 'That is this conversation.', isError: true };
    // Another project with a coordinator takes work through it (2026-11-17 user's rule).
    const meant = this.#meant(self, target, args);
    if (meant) target = meant.coordinator;

    let project: Awaited<ReturnType<typeof projectFolder>> | null = null;
    let attachmentIds: string[] = [];
    try {
      attachmentIds = await keepHere(host, files);
      project = target ? null : await projectFolder(host, String(args.project));
      const settings = project ? await inherited(host, self, args) : null;
      const compact = compactAsked(args.compact);
      if (compact && !this.#leads(self, target)) return { text: COMPACT_REFUSED, isError: true };
      const { reached, delivery, notCompacted } = await this.send(self, target, text, {
        title: optional(args.title), role: optional(args.role), ...(args.notice === true ? { kind: 'notice' as const, told: true } : {}), ...(meant ? { meant: meant.what } : {}),
        ...(project && settings ? { create: { ...settings, kind: 'project' as const, cwd: project.path } } : {}), ...(compact ? { compact } : {}), attachmentIds
      });
      const renamed = found?.former ? ` It is called "${reached.title}" now, no longer "${found.former}".` : '';
      const redirected = meant ? ` That project has a coordinator, so it went to it instead of ${meant.what}; it decides who does it.` : '';
      const uncompacted = notCompacted ? ` It was not compacted: ${notCompacted}.` : '';
      return `Sent to conversation ${reached.id} ("${reached.title}") in ${reached.cwd}${withFiles(files.length)}.${renamed}${redirected}${uncompacted} ${deliveryText(delivery)} ${answerText(args.notice === true)}`;
    } catch (error) {
      await project?.undo();
      await discard(host, attachmentIds);
      return { text: errorText(error), isError: true };
    }
  }

  /// The coordinator a message for another project goes to instead, and what it was meant for: a
  /// conversation of that project, or a new one there. None within the sender's own project.
  #meant(self: { id: string; cwd: string } | null, target: Conversation | null, args: { project?: unknown; title?: unknown; role?: unknown }) {
    const cwd = target?.cwd ?? (optional(args.project) ? folderPath(this.#host.paths.home, String(args.project).trim()) : null);
    if (!cwd || cwd === self?.cwd) return null;
    const coordinator = this.#options.coordinatorOf(cwd);
    if (!coordinator || coordinator.id === target?.id || coordinator.id === self?.id) return null;
    const named = optional(args.role) ?? optional(args.title);
    return { coordinator, what: target ? `conversation "${target.title}"` : `a new conversation${named ? ` "${named}"` : ''}` };
  }

  /// `conversation_reply`: the answer to messages this turn received, to one sender or the only one.
  async replyTool(args: Record<string, unknown>, conversationId: string): Promise<{ text: string; isError?: boolean } | string> {
    const host = this.#host;
    const text = String(args.text ?? '').trim();
    if (!text) return { text: 'The answer is empty.', isError: true };
    const self = host.read.requireConversation(conversationId);
    const turn = host.read.runningTurn(self.id);
    if (!turn) return { text: 'No message waits for an answer in this turn.', isError: true };
    const { asks, turnIds } = asksOf(host, self.id, turn);
    const answered = answeredIn(host, self.id, turnIds);
    const senders = bySender(asks);
    if (!senders.length) return { text: 'No message waits for an answer in this turn; conversation_send starts an exchange.', isError: true };
    const wanted = optional(args.to);
    // Without `to`: the one not answered yet, else the only one.
    const unanswered = bySender(asks.filter(ask => !answered.has(ask.key)));
    const chosen = wanted
      ? senders.filter(ask => ask.from === wanted || asks.some(other => other.line === wanted && other.from === ask.from) || this.#senderName(ask)?.toLowerCase() === wanted.trim().toLowerCase())
      : unanswered.length ? unanswered : senders;
    if (!chosen.length) return { text: `No message in this turn came from "${wanted}". It has messages from: ${senders.map(ask => this.#describeSender(ask)).join('; ')}.`, isError: true };
    if (chosen.length > 1) return { text: `Messages came from more than one conversation: ${chosen.map(ask => this.#describeSender(ask)).join('; ')}. Say which with \`to\`.`, isError: true };
    const sender = chosen[0]!;
    const keys = asks.filter(ask => ask.from === sender.from && ask.machine === sender.machine);
    const here = party(self);
    let files: File[];
    try {
      files = await named(self.cwd, args.files);
    } catch (error) {
      return { text: errorText(error), isError: true };
    }
    if (sender.machine) {
      const answer = randomUUID();
      const answers: Reply[] = keys.map((ask, index) => ({
        to: ask.from, key: ask.key, text: index === 0 ? limited(text) : null, status: 'completed', state: '已收到回答', from: here, ...(index === 0 ? { answer } : {})
      }));
      // An answer with files goes now or not at all, so its sender is not told of files that never came.
      if (files.length) {
        const failed = await this.#replyAway(sender.machine, answers[0]!, files);
        if (failed) return { text: failed, isError: true };
      }
      answers.slice(files.length ? 1 : 0).forEach(answer => reply(host, sender.machine!, answer));
    } else if (host.read.conversation(sender.from)) {
      let attachmentIds: string[] = [];
      try {
        attachmentIds = await keepHere(host, files);
        // Its role may have gone to another while the files were copied.
        const to = heirOf(host, sender.from);
        await this.#held.give(self.id, to, held => host.send({
          requestId: `relay:${randomUUID()}`, conversationId: to, asAgent: self.id, text: [limited(text), ...held].join('\n\n'), attachmentIds,
          context: [replyNote(here), ...(sender.line || to !== sender.from ? [HEIR_NOTE] : [])], meta: { kind: 'reply', from: self.id } satisfies Relayed
        }));
      } catch (error) {
        await discard(host, attachmentIds);
        return { text: errorText(error), isError: true };
      }
      for (const ask of keys) this.#settle(ask.line ?? ask.from, ask.key, { status: 'completed', display: sentDisplay(here, 'done', '已收到回答') });
    } else if (files.length) {
      return { text: 'The conversation that asked is gone, so the answer and its files were not sent.', isError: true };
    }
    // Where the conversation was when it answered: work after it means the final answer goes too.
    const at = host.read.recentItems(self.id, 1)[0]?.position ?? -1;
    recordAnswered(host, self.id, turn.id, keys, at);
    return `Answered ${this.#describeSender(sender)}${withFiles(files.length)}.${cutNote(text)} If this turn goes on with what it asked, it also gets the turn's final answer; if this answer is all it needs, end the turn.`;
  }

  #senderName(ask: Ask): string | null {
    return ask.machine ? null : this.#host.read.conversation(ask.from)?.title ?? null;
  }

  #describeSender(ask: Ask): string {
    const name = this.#senderName(ask);
    return `${ask.from}${name ? ` ("${name}")` : ''}${ask.machine ? ` on ${this.#host.machines.find(ask.machine)?.name ?? ask.machine}` : ''}`;
  }

  /// When a turn ends, its senders are answered. Those of one a restart cut are by the turn that
  /// goes on from it, or told when none will (`turnAbandoned`).
  turnEnded(conversation: Conversation, turn: Turn): void {
    if (turn.failure?.class !== 'host_restart') this.answer(conversation, turn);
  }

  /// Each sender still waiting gets the turn's final answer once, and each of its lines its state.
  answer(conversation: Conversation, turn: Turn): void {
    const host = this.#host;
    const { asks, turnIds } = asksOf(host, conversation.id, turn);
    const answered = answeredIn(host, conversation.id, turnIds);
    forgetAnswered(host, conversation.id, turnIds);
    // One answered at once hears again only when the turn went on working after that answer, as
    // after a word that the message came: what it asked for is in the final answer.
    const worked = new Map<number, boolean>();
    const workedAfter = (at: number) => worked.get(at) ?? worked.set(at, workSince(host, conversation.id, new Set(turnIds), at)).get(at)!;
    // Why a turn failed goes also to those its agent had nothing for.
    const none = nothingFor(host, turn, asks);
    const open = asks.filter(ask => {
      const at = answered.get(ask.key);
      return !none(ask) && (at === undefined || (turn.status !== 'interrupted' && workedAfter(at)));
    });
    // Work it goes on with in the background is what they asked for too, also of those it
    // answered at once: the turn its agent begins by itself once that is done answers them again.
    const going = turn.status === 'completed' && conversation.continues === 'background';
    if (going) carry(host, conversation.id, [...carried(host, conversation.id), ...asks]);
    else if (takesCarried(host, conversation.id, turn)) carry(host, conversation.id, []);
    const here = party(conversation);
    // What it goes on with in the background is still to come: their lines go on waiting.
    for (const ask of going ? [] : asks.filter(entry => none(entry) && !answered.has(entry.key))) {
      if (ask.machine) reply(host, ask.machine, { to: ask.from, key: ask.key, text: null, nothing: true, status: 'completed', state: NO_ANSWER, from: here });
      else if (host.read.conversation(ask.from)) this.#nothingFrom(here, ask.line ?? ask.from, ask.key);
    }
    const told = new Set<string>();
    for (const ask of open.filter(entry => entry.machine)) {
      const first = !told.has(`${ask.machine}:${ask.from}`);
      told.add(`${ask.machine}:${ask.from}`);
      const text = first && turn.status !== 'interrupted' ? turnAnswer(host, turn) : null;
      reply(host, ask.machine!, {
        to: ask.from, key: ask.key, text, status: settled(turn), state: stateName(turn), from: here, ...(text === null ? {} : { answer: randomUUID() })
      });
    }
    const local = open.filter(entry => !entry.machine);
    const senders = new Set(local.map(ask => ask.from).filter(from => host.read.conversation(from)));
    for (const ask of local) {
      if (!senders.has(ask.from)) continue;
      this.#settle(ask.line ?? ask.from, ask.key, { status: settled(turn), display: sentDisplay(here, turn.status === 'completed' ? 'done' : 'failed', stateName(turn)) });
    }
    // Stopped by the user, who knows and decides what comes next: no answer goes.
    const sent = (turn.status === 'interrupted' ? [] : [...senders]).map(sender =>
      this.#held.give(conversation.id, sender, held => host.send({
        requestId: `relay:${randomUUID()}`, conversationId: sender, asAgent: conversation.id, text: [turnAnswer(host, turn), ...held].join('\n\n'),
        context: [replyNote(here, going), ...(local.some(ask => ask.from === sender && ask.line) ? [HEIR_NOTE] : [])], meta: { kind: 'reply', from: conversation.id, ...(going ? { going } : {}) } satisfies Relayed
      })).then(() => local.filter(ask => ask.from === sender), (error: unknown) => {
        host.log('reply.failed', { conversationId: conversation.id, error: String(error) });
        return [];
      }));
    // What goes of a turn that did not complete is why, not its answer.
    if (turn.status === 'completed' && (asks.length || turn.ext.relay)) {
      const atOnce = asks.filter(ask => answered.has(ask.key)), away = open.filter(ask => ask.machine);
      void Promise.all(sent).then(local => host.answeredTo(turn.id, bySender([...atOnce, ...away, ...local.flat()])
        .map(ask => ({ conversationId: ask.from, ...(ask.machine ? { machine: ask.machine } : {}) }))))
        .catch(error => host.log('answered.failed', { conversationId: conversation.id, error: String(error) }));
    }
    this.#tellHeld(conversation);
  }

  /// What the agent left in the background ended with no turn of its own after it: its agent heard
  /// of that within another turn, or it was lost. Those who wait for it are told, with the last thing
  /// it said, which may answer someone else.
  backgroundEnded(conversation: Conversation): void {
    const host = this.#host;
    const asks = carried(host, conversation.id);
    if (!asks.length || conversation.continues === 'background' || host.read.runningTurn(conversation.id) || toGoOn(host, conversation.id)) return;
    carry(host, conversation.id, []);
    const last = host.read.conversationTurns(conversation.id).findLast(turn => turn.status === 'completed');
    const answer = last ? finalAnswer(host, last.id) : '';
    const text = limited(`留在后台的工作已经结束，之后没有单独的回答。${answer ? `最近的回答如下，可能是回答别的问题的：\n\n${answer}` : ''}`);
    const here = party(conversation);
    const telling = new Set(bySender(asks));
    for (const ask of asks) {
      // Each line ends; the words go to each sender once.
      const tells = telling.has(ask);
      if (ask.machine) {
        reply(host, ask.machine, { to: ask.from, key: ask.key, text: tells ? text : null, status: 'completed', state: '已收到回答', from: here, ...(tells ? { answer: randomUUID() } : {}) });
      } else if (host.read.conversation(ask.from)) {
        this.#settle(ask.line ?? ask.from, ask.key, { status: 'completed', display: sentDisplay(here, 'done', '已收到回答') });
        if (tells) void host.send({
          requestId: `relay:${randomUUID()}`, conversationId: ask.from, asAgent: conversation.id, text,
          context: [replyNote(here), ...(ask.line ? [HEIR_NOTE] : [])], meta: { kind: 'reply', from: conversation.id } satisfies Relayed
        }).catch(error => host.log('reply.failed', { conversationId: conversation.id, error: String(error) }));
      }
    }
  }

  /// A conversation archived or deleted answers nothing more: what conversations here still wait
  /// for from it ends, so they do not go on waiting.
  gone(target: Conversation): void {
    const host = this.#host;
    const state = target.deletedAt ? '对方已删除' : '对方在归档里';
    for (const sender of host.read.conversations()) {
      if (sender.id === target.id) continue;
      for (const item of host.read.awaitingItems(sender.id)) {
        if (item.kind !== 'x.relay.sent' || item.data.conversationId !== target.id || item.data.machine) continue;
        host.putItem({ conversationId: sender.id, key: item.nativeId!.slice('relay:'.length), kind: 'x.relay.sent', status: 'cancelled', data: { display: sentDisplay(party(target), 'failed', state) } });
      }
    }
  }

  /// An answer with files for a sender on another machine, which fetches them before it delivers
  /// it: why it did not go, or null once it is there.
  async #replyAway(machine: string, answer: Reply, files: File[]): Promise<string | null> {
    const host = this.#host;
    const name = host.machines.find(machine)?.name ?? machine;
    if (!await host.machines.ready(machine, READY_MS)) return `${name} cannot be reached now, so the answer and its files were not sent.`;
    const offered = await this.offers.offer(files);
    try {
      await askAgain(host, machine, 'replyFiles', { ...answer, files: offered.files, filesKey: offered.key } satisfies Reply);
      return null;
    } catch (error) {
      return olderHost(error, 'replyFiles') ? olderText(name) : `The answer was not sent: ${errorText(error)}`;
    } finally {
      this.offers.withdraw(offered.key);
    }
  }

  /// Sends to a conversation on another machine, which delivers it as a message from this one,
  /// once it has the files the message carries.
  async #sendAway(
    machine: MachineInfo, self: Conversation, args: Record<string, unknown>, text: string, files: File[],
    preResolved?: { to: string | null; receiver: string | null | undefined; former: string | null }
  ) {
    const host = this.#host;
    const to = optional(args.to) ?? optional(args.conversationId);
    const project = optional(args.project);
    if (!to && !project) return { text: 'Give `to`, the name or id of a conversation, or a project to start one in. project_conversations lists them.', isError: true };
    if (!await host.machines.ready(machine.id, READY_MS)) return { text: `${machine.name} cannot be reached now.`, isError: true };
    const resolved = preResolved ?? await resolveAway(host, machine, { to, project, byId: Boolean(args.conversationId && !optional(args.to)), hasFiles: files.length > 0, backMs: BACK_MS });
    if ('error' in resolved) return { text: resolved.error, isError: true };
    const counted = (id: string) => host.state.get<number>(pairKey(self.id, `${machine.id}:${id}`)) ?? 0;
    let expectedReceiver = resolved.receiver;
    const key = `${args.notice === true ? NOTICE_KEY : ''}${randomUUID()}`;
    const base: Delivery = {
      text, to: resolved.to, project, title: optional(args.title), role: optional(args.role), agent: optional(args.agent),
      model: optional(args.model), effort: optional(args.effort), key, ...(args.notice === true ? { notice: true as const } : {}),
      from: { ...party(self), agent: self.agent, model: self.model, effort: self.effort, permissionMode: self.permissionMode }
    };
    let reached: (Party & { delivery: string; turnId: string; former?: string | null; meant?: string | null }) | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const checkId = expectedReceiver ?? (expectedReceiver === undefined ? resolved.to : null);
      if (checkId && counted(checkId) + 1 > this.#options.limit()) {
        return { text: `These two conversations have used their ${this.#options.limit()} messages. Ask the user how to go on.`, isError: true };
      }
      const delivery: Delivery = expectedReceiver !== undefined ? { ...base, expectedReceiver } : base;
      const offered = files.length ? await this.offers.offer(files) : null;
      let result: Delivered;
      try {
        result = await askAgain<Delivered>(host, machine.id, offered ? 'deliverFiles' : 'deliver', offered ? { ...delivery, files: offered.files, filesKey: offered.key } : delivery);
      } catch (error) {
        if (offered && olderHost(error, 'deliverFiles')) return { text: olderText(machine.name), isError: true };
        return { text: `${offered ? 'Nothing was sent: ' : ''}${errorText(error)}`, isError: true };
      } finally {
        if (offered) this.offers.withdraw(offered.key);
      }
      if ('recheck' in result) { expectedReceiver = result.recheck; continue; }
      reached = result;
      break;
    }
    if (!reached) return { text: `The coordinator for that project on ${machine.name} kept changing; try sending again.`, isError: true };
    host.state.set(pairKey(self.id, `${machine.id}:${reached.id}`), counted(reached.id) + 1);
    const target: Party = { id: reached.id, title: reached.title, cwd: reached.cwd, kind: reached.kind, machine: machine.id, machineName: machine.name };
    this.#writeLine(self, key, { conversationId: reached.id, machine: machine.id }, args.notice === true ? { status: 'completed', display: sentDisplay(target, 'done', '已通知') } : null, target);
    const former = reached.meant ? null : (reached.former ?? resolved.former);
    const renamed = former ? ` It is called "${reached.title}" now, no longer "${former}".` : '';
    const redirected = reached.meant ? ` That project has a coordinator, so it went to it instead of ${reached.meant}; it decides who does it.` : '';
    return `Sent to conversation ${reached.id} ("${reached.title}") in ${reached.cwd} on ${machine.name}${withFiles(files.length)}.${renamed}${redirected} ${deliveryText(reached.delivery)} ${answerText(args.notice === true)}`;
  }

  /// A message from a conversation on another machine, delivered here as one from its agent.
  async deliver(from: MachineInfo, params: Delivery): Promise<Delivered> {
    const host = this.#host;
    const route = () => {
      const found = params.to ? find(host, this.#options.names, '', params.to, { exact: true }) : null;
      if (found && 'error' in found) throw new Error(found.error.replace('project_conversations lists them.', `project_conversations lists them on ${host.info.name}.`));
      // From another machine, always another project: one with a coordinator takes it through it.
      const meant = this.#meant(null, found?.conversation ?? null, params);
      return { found, meant, target: meant?.coordinator ?? found?.conversation ?? null };
    };
    let { found, meant, target } = route();
    if (params.expectedReceiver !== undefined && target && target.id !== params.expectedReceiver) return { recheck: target.id };
    // Its files come first: a message whose files did not come whole is not delivered.
    const attachmentIds = params.files?.length ? await fetchFiles(host, from.id, params.filesKey ?? '', params.files) : [];
    try {
      // The project may have another coordinator by now.
      if (attachmentIds.length) ({ found, meant, target } = route());
    } catch (error) {
      await discard(host, attachmentIds);
      throw error;
    }
    if (params.expectedReceiver !== undefined && target && target.id !== params.expectedReceiver) {
      await discard(host, attachmentIds);
      return { recheck: target.id };
    }
    const project = target ? null : await projectFolder(host, String(params.project ?? '')).catch(async (error: unknown) => {
      await discard(host, attachmentIds);
      throw error;
    });
    const sender: Party = { id: params.from.id, title: params.from.title, cwd: params.from.cwd, kind: params.from.kind, machine: from.id, machineName: from.name };
    const sent = await host.send({
      requestId: `relay:${params.key}`, text: params.text, asAgent: { machine: from.id, conversationId: params.from.id }, attachmentIds,
      context: [params.notice ? noticeNote(sender) : messageNote(sender), ...(meant ? [redirectNote(meant.what)] : [])],
      meta: { kind: params.notice ? 'notice' : 'message', from: params.from.id, machine: from.id, party: sender, key: params.key, ...(meant ? { meant: meant.what } : {}) } satisfies Relayed,
      ...(this.member(target, target?.cwd ?? project?.path ?? null) ? { answersSender: true } : {}),
      ...(target ? { conversationId: target.id } : { create: { ...await inherited(host, params.from, params), kind: 'project' as const, cwd: project!.path } })
    }).catch(async (error: unknown) => {
      await project?.undo();
      await discard(host, attachmentIds);
      throw error;
    });
    if (!target && optional(params.title) && !optional(params.role)) host.setTitle(sent.conversationId, params.title!);
    if (!target && optional(params.role)) this.#options.assignRole(sent.conversationId, params.role!);
    const reached = host.read.requireConversation(sent.conversationId);
    return { ...party(reached), delivery: sent.delivery, turnId: sent.turnId, former: meant ? null : found?.former ?? null, meant: meant?.what ?? null };
  }

  /// The answer of a conversation on another machine to one here.
  async received(from: MachineInfo, params: Reply): Promise<null> {
    const host = this.#host;
    if (params.key.startsWith(NOTICE_KEY)) return null;
    // One with files tells its sender they did not come, as it would if they had not come whole.
    if (!host.read.conversation(params.to)) {
      if (params.files?.length) throw new Error(`The conversation that asked is gone from ${host.info.name}, so the answer and its files were not sent.`);
      return null;
    }
    const other: Party = { ...params.from, machine: from.id, machineName: from.name };
    const settle = () => this.#settle(params.to, params.key, { status: params.status, display: sentDisplay(other, params.status === 'completed' ? 'done' : 'failed', params.state) });
    if (params.nothing) {
      this.#nothingFrom(other, params.to, params.key);
      return null;
    }
    if (params.text === null) {
      settle();
      return null;
    }
    const attachmentIds = params.files?.length ? await fetchFiles(host, from.id, params.filesKey ?? '', params.files) : [];
    // Read once the files are here: its role may have gone to another while they came.
    const to = heirOf(host, params.to);
    await host.send({
      requestId: `relay:reply:${params.answer ?? params.key}`, conversationId: to, asAgent: { machine: from.id, conversationId: params.from.id }, text: params.text, attachmentIds,
      context: [replyNote(other), ...(to === params.to ? [] : [HEIR_NOTE])], meta: { kind: 'reply', from: params.from.id, machine: from.id, party: other } satisfies Relayed
    }).catch(async (error: unknown) => {
      await discard(host, attachmentIds);
      throw error;
    });
    // Once it is in: the line of one that did not get in still waits for it.
    settle();
    return null;
  }

  flush(machine: string): void {
    flush(this.#host, machine);
  }

  /// The sender's line about a message it sent, in its running turn: waiting for the answer (the
  /// sender goes on after its turn ends, `continues: reply`), or `done` already, or as it ended
  /// when its answer came before this.
  #writeLine(self: Conversation, key: string, data: Record<string, unknown>, done: Settled | null, reached: Party): void {
    const ended = this.#early.get(key) ?? done;
    this.#early.delete(key);
    const line = ended ?? { status: 'running' as const, display: sentDisplay(reached, 'running', '已发给') };
    this.#host.putItem({
      conversationId: self.id, key, kind: 'x.relay.sent', status: line.status, turnId: this.#host.read.runningTurn(self.id)?.id ?? null,
      data: { ...data, ...(ended ? {} : { awaiting: true }), display: line.display }
    });
  }

  /// The sender's line ends, shown as no answer follows it, and its agent learns so as its next turn
  /// starts: it is not woken for that.
  #nothingFrom(other: Party, conversationId: string, key: string): void {
    this.#settle(conversationId, key, { status: 'completed', display: sentDisplay(other, 'done', NO_ANSWER) });
    this.#host.putItem({ conversationId, key, kind: 'x.relay.sent', status: 'completed', data: { awaiting: false } });
    const to = heirOf(this.#host, conversationId);
    this.#host.state.set(NOTHING, [...new Set([...this.#host.state.get<string[]>(NOTHING, to) ?? [], other.title])], to);
  }

  /// What the agent is told ahead of a turn of those that read its messages and had no answer.
  nothingNote(conversation: Conversation): string | null {
    const titles = this.#host.state.get<string[]>(NOTHING, conversation.id);
    if (!titles) return null;
    this.#host.state.set(NOTHING, null, conversation.id);
    return `Read what you sent, and had nothing to say to it: ${titles.map(title => `"${title}"`).join(', ')}. No answer to that is still to come.`;
  }

  /// How a sender's line ended; kept a while for a line not written yet.
  #settle(conversationId: string, key: string, ended: Settled): void {
    this.#early.set(key, ended);
    setTimeout(() => this.#early.delete(key), EARLY_MS).unref();
    this.#host.putItem({ conversationId, key, kind: 'x.relay.sent', status: ended.status, data: { display: ended.display } });
  }
}

/// A call that tells the other machine something under a key of its own: made again when that
/// machine restarted before it answered, as it takes what it already has as it did the first time.
async function askAgain<T>(host: HostApi, machine: string, method: string, params: unknown): Promise<T> {
  for (;;) {
    try {
      return await host.machines.call<T>(machine, method, params);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'gone' || !await host.machines.ready(machine, BACK_MS)) throw error;
    }
  }
}

export { projectFolder } from './directory.ts';

export const COMPACT_REFUSED = 'Only the project\'s coordinator has one of its conversations compacted before a new question, and not itself.';

/// `compact` as an agent gives it: what to keep, or yes; null when it is not asked for.
export function compactAsked(value: unknown): { keep: string | null } | null {
  if (value === true) return { keep: null };
  if (typeof value !== 'string' || !value.trim() || /^(false|no)$/i.test(value.trim())) return null;
  return { keep: /^(true|yes)$/i.test(value.trim()) ? null : value.trim() };
}
