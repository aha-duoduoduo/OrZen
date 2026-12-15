import { randomUUID } from 'node:crypto';
import type { Log, SendResult } from '../contracts/extensions.ts';
import type { Item, MachineRequest, Question, RequestAnswer, RequestData, Sender } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { ConversationRunner } from './runner.ts';
import type { HostEventEmitter, SendParams } from './service.ts';
import * as transitions from './transitions/index.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import { quickChoices } from '../contracts/request-choices.ts';

// Requests to the user, and where each answer goes: to the agent that asked, to the extension
// that asked, or, for a question the agent did not wait on, into the conversation as a message.

export interface RequestDependencies {
  store: Store;
  events: HostEventEmitter;
  log: Log;
  /// The conversation's runner, when it has one.
  runner(conversationId: string): ConversationRunner | undefined;
  /// Whether the agent that asked takes the words a denial comes with (`declineReason`).
  takesReason(request: Item): boolean;
  send(params: SendParams): Promise<SendResult>;
}

export class ConversationRequests {
  #deps: RequestDependencies;
  /// Requests extensions put to the user, by item, with where the answer goes.
  #asks = new Map<string, { conversationId: string; resolve: (answer: RequestAnswer | null) => void }>();
  /// The machine's own requests, in the order they came: in no conversation, kept nowhere.
  #machine = new Map<string, { request: MachineRequest; resolve: (answer: RequestAnswer | null) => void }>();

  constructor(dependencies: RequestDependencies) {
    this.#deps = dependencies;
  }

  /// Answers a request, or the original of a request shown in a parent conversation.
  respond(itemId: string, answer: RequestAnswer, by: Sender): void {
    const own = this.#machine.get(itemId);
    if (own) {
      const chosen = ownAnswer(own.request.data, answer);
      // Which device answered, and with what, for telling later where an answer came from; the
      // password itself never.
      this.#deps.log('machine.answered', {
        itemId, client: by.kind === 'user' ? by.client ?? null : null,
        ...('choice' in chosen ? { choice: chosen.choice, password: Boolean(chosen.password) } : {})
      });
      this.#settle(itemId, chosen);
      return;
    }
    const { store, log } = this.#deps;
    const shown = store.item(itemId);
    if (!shown || shown.kind !== 'request' || shown.status !== 'pending') throw new HostError('expired', '该请求已失效');
    const original = (shown.data.forwardedFrom as { itemId?: string } | undefined)?.itemId;
    const request = (original && store.item(original)) || shown;
    // The original may have been answered where it was asked, or have lapsed, since it was shown here.
    if (request.status !== 'pending') {
      if (request !== shown) store.write(tx => transitions.resolveRequest(tx, shown.id, 'expired'));
      throw new HostError('expired', '该请求已失效');
    }
    const data = request.data as RequestData;
    if (data.request === 'question' && data.asMessage) {
      const text = answerText(data.questions, answer);
      // A reply in place of the choices answers the question; it refuses nothing.
      const recorded = 'answers' in answer || !text ? answer : transitions.messageAnswer(data.questions, text);
      store.write(tx => transitions.resolveRequest(tx, request.id, 'answered', recorded, by));
      this.#deps.runner(request.conversationId)?.answered(request.id);
      if (text) {
        void this.#deps.send({ requestId: randomUUID(), from: by, conversationId: request.conversationId, text })
          .catch(error => log('answer.send.failed', { itemId: request.id, error: errorText(error) }));
      }
      return;
    }
    const ask = this.#asks.get(request.id);
    if (ask) {
      const chosen = ownAnswer(data, answer);
      this.#asks.delete(request.id);
      // A password is for the extension that asked, not for the records every device reads.
      const recorded = 'choice' in chosen ? { choice: chosen.choice } : chosen;
      store.write(tx => transitions.resolveRequest(tx, request.id, 'answered', recorded, by));
      ask.resolve(chosen);
      return;
    }
    const runner = this.#deps.runner(request.conversationId);
    const responder = runner?.responder(request.id);
    if (!runner || !responder) {
      store.write(tx => transitions.resolveRequest(tx, request.id, 'expired'));
      throw new HostError('expired', '该请求已失效');
    }
    store.write(tx => {
      transitions.resolveRequest(tx, request.id, 'answered', answer, by);
      // Chosen with a plan's approval, it is the conversation's own from here.
      if ('permissionMode' in answer && answer.permissionMode) transitions.updateConversation(tx, request.conversationId, { permissionMode: answer.permissionMode, followsPermission: undefined });
    });
    runner.answered(request.id);
    responder(answer);
    // Words with a denial say what to do instead: an agent that cannot take them with it gets
    // them as the next message, into its turn while that runs.
    const words = 'decision' in answer && answer.decision === 'deny' ? answer.message?.trim() : '';
    if (words && !this.#deps.takesReason(request)) {
      void this.#deps.send({ requestId: randomUUID(), from: by, conversationId: request.conversationId, text: words })
        .catch(error => log('answer.send.failed', { itemId: request.id, error: errorText(error) }));
    }
  }

  /// An extension's question to the user, shown and answered like an agent's request; with no
  /// conversation, the machine's own.
  ask(conversationId: string | null, given: RequestData, signal?: AbortSignal): Promise<RequestAnswer | null> {
    const quick = given.request === 'permission' && given.choices ? quickChoices(given.choices) : null;
    const data: RequestData = quick && given.request === 'permission' ? { ...given, quick } : given;
    if (conversationId === null) return this.#askMachine(data, signal);
    const { store } = this.#deps;
    if (!store.conversation(conversationId)) throw new HostError('not_found', '对话不存在');
    if (signal?.aborted) return Promise.resolve(null);
    const item = store.write(tx => transitions.openRequest(tx, conversationId, null, data));
    this.opened(item);
    return new Promise(resolve => {
      this.#asks.set(item.id, { conversationId, resolve });
      signal?.addEventListener('abort', () => {
        if (!this.#asks.delete(item.id)) return;
        store.write(tx => transitions.resolveRequest(tx, item.id, 'cancelled'));
        resolve(null);
      }, { once: true });
    });
  }

  /// The machine's own requests waiting, oldest first.
  machineRequests(): MachineRequest[] {
    return [...this.#machine.values()].map(entry => entry.request);
  }

  #askMachine(data: RequestData, signal?: AbortSignal): Promise<RequestAnswer | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const request: MachineRequest = { id: randomUUID(), kind: 'request', status: 'pending', data, createdAt: new Date().toISOString() };
    return new Promise(resolve => {
      this.#machine.set(request.id, { request, resolve });
      // The list first: what is told of the one opened (the Lock Screen's items) has it.
      this.#deps.events.emit('machineRequests', this.machineRequests());
      this.#deps.events.emit('machineRequestOpened', request);
      signal?.addEventListener('abort', () => this.#settle(request.id, null), { once: true });
    });
  }

  /// A machine's request answered, or taken back: it goes, and the apps are told.
  #settle(id: string, answer: RequestAnswer | null): void {
    const own = this.#machine.get(id);
    if (!own) return;
    this.#machine.delete(id);
    this.#deps.events.emit('machineRequests', this.machineRequests());
    own.resolve(answer);
  }

  /// Requests from extensions in these conversations, or in all, go away unanswered.
  drop(conversationIds: string[] | null): void {
    for (const [itemId, ask] of this.#asks) {
      if (conversationIds && !conversationIds.includes(ask.conversationId)) continue;
      this.#asks.delete(itemId);
      ask.resolve(null);
    }
    if (!conversationIds) for (const id of [...this.#machine.keys()]) this.#settle(id, null);
  }

  /// Tells of a new request; a subagent's is answered where its copy shows, at the top conversation.
  opened(item: Item): void {
    const { store, events } = this.#deps;
    const forwarded = (item.data.forwardedTo as { itemId?: string } | undefined)?.itemId;
    const shown = (forwarded && store.item(forwarded)) || item;
    const conversation = store.conversation(shown.conversationId);
    if (conversation) events.emit('requestOpened', conversation, shown);
  }
}

/// Answers to questions an agent asked without waiting, said as the user would: the choice alone
/// for one question, each question with its answer for several.
function answerText(questions: Question[], answer: RequestAnswer): string {
  if (!('answers' in answer)) return ('message' in answer ? answer.message?.trim() : '') ?? '';
  const said = questions.map(question => ({ question, chosen: (answer.answers[question.id] ?? []).join('、') })).filter(entry => entry.chosen);
  return said.length === 1 && questions.length === 1 ? said[0]!.chosen : said.map(entry => `${entry.question.question}：${entry.chosen}`).join('\n');
}

/// The answer to an extension's request, by its own buttons alone: allowing or denying, as its
/// notification's and the Live Activity's buttons answer, is the one of them that does so (`quick`).
function ownAnswer(data: RequestData, answer: RequestAnswer): RequestAnswer {
  if (data.request !== 'permission' || !data.choices) return answer;
  const quick = data.quick;
  const chosen = quick && 'decision' in answer && answer.decision !== 'allowForSession' ? { choice: quick[answer.decision] } : answer;
  if (!('choice' in chosen) || !data.choices.some(choice => choice.id === chosen.choice)) throw new HostError('invalid', '没有这个选项');
  return chosen;
}
