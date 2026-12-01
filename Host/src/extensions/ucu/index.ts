import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONVERSATION_VARIABLE } from '../../contracts/agents.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import { LineProcess } from '../../contracts/line-process.ts';
import type { RequestAnswer, RequestChoice } from '../../contracts/records.ts';
import { ucuProgram } from '../../contracts/ucu.ts';
import { identity } from '../../identity.ts';

/// Where the machine's Host keeps this extension's data (`config.ts`, `defaultDataDirectory`).
const OWN_DATA = join('Library', 'Application Support', identity.hostFolder, 'extension-data', 'ucu');

export interface UcuOptions {
  /// The program and its first arguments; the user's own `ucu` when not given.
  command?: string[];
  restartMs?: number;
  replyTimeoutMs?: number;
}

/// What waits for the user in UCU, as `ucu requests` tells it (UCU's documentation).
interface WaitingRequest {
  id: string;
  createdAt?: string;
  source?: 'ucu' | 'system';
  title: string;
  body?: string;
  actions: RequestChoice[];
  passwordRejected?: boolean;
  hasScreenshot?: boolean;
  origin?: Origin;
}

interface Origin {
  env?: Record<string, string>;
}

type UcuEvent =
  | { type: 'snapshot'; requests?: WaitingRequest[] }
  | { type: 'request.opened' | 'request.updated'; request: WaitingRequest }
  | { type: 'request.closed'; id: string; reason: string; action?: string; callWaiting?: boolean }
  | { type: 'request.auto'; title: string; rule?: string; origin?: Origin; at?: string }
  | ({ type: 'reply'; id: number } & Reply);

interface Reply {
  ok?: boolean;
  error?: string;
  png?: string;
}

/// One request on show, with the way to take its card back.
interface Shown {
  request: WaitingRequest;
  /// The conversation that asked; null for the machine's own, a system dialog no conversation is
  /// known for.
  conversationId: string | null;
  taken: AbortController;
}

/// Shows what waits for the user in UCU in the conversation that caused it, on the same card as an
/// agent's request, and passes the answer back; UCU's own panel stays, and whichever is answered
/// first counts. A system dialog no conversation can be told for, which may sit unseen on another
/// desktop, is the machine's own request: shown in whatever conversation the user is looking at,
/// written into none (the user's choice of 2026-11-18, after they piled up in a conversation of
/// their own); UCU's own cards with no conversation stay on the Mac's screen alone. UCU holds what
/// is open, so this keeps nothing across a restart, and without UCU it stays idle. Nothing here is
/// offered to agents.
export function ucu(options: UcuOptions = {}): Extension {
  let stopping = () => {};
  return {
    name: 'ucu',
    description: '把 UCU 里等你处理的事显示到对话里，并把回答送回去',
    setup(host) {
      // The user's own UCU is the machine's Host's alone, the one in its usual folder: a Host
      // started for a test, in a folder of its own, answered real system dialogs on 2026-11-29.
      if (!options.command && (process.platform !== 'darwin' || host.paths.data !== join(host.paths.home, OWN_DATA))) return;
      const bridge = new Bridge(host, options);
      stopping = () => bridge.stop();
      host.method('screenshot', params => bridge.screenshot(params));
      host.on('conversationDeleted', conversation => bridge.moveFrom(conversation.id));
      // Started as a task, which runs once the Host has settled what its last run left: requests
      // open by then would be taken for ones that restart cut.
      host.tasks.handle('start', async () => {
        bridge.start();
        return { status: 'done' };
      });
      host.tasks.schedule({ kind: 'start' });
    },
    async stop() {
      stopping();
    }
  };
}

class Bridge {
  #host: HostApi;
  /// Given for a test; else found each time it is started (contracts/ucu.ts).
  #command: string[] | null;
  #restartMs: number;
  #replyTimeoutMs: number;
  #shown = new Map<string, Shown>();
  #process: LineProcess | null = null;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #started = false;
  #nextCommand = 1;

  constructor(host: HostApi, options: UcuOptions) {
    this.#host = host;
    this.#command = options.command ?? null;
    this.#restartMs = options.restartMs ?? 5_000;
    this.#replyTimeoutMs = options.replyTimeoutMs ?? 10_000;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#run();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    void this.#process?.stop({ terminate: true, graceMs: 1_000 });
    this.#takeAll();
  }

  /// A dialog's picture, for a card that has one.
  async screenshot(params: Record<string, unknown>): Promise<{ png: string }> {
    if (typeof params.id !== 'string') throw new HostError('invalid', '缺少请求');
    const reply = await this.#send({ screenshot: params.id });
    if (!reply.png) throw new HostError('not_found', '这个框已经没有了');
    return { png: reply.png };
  }

  /// A conversation deleted while it waited: what it asked goes on the same way as one with none.
  moveFrom(conversationId: string): void {
    for (const shown of this.#shown.values()) {
      if (shown.conversationId !== conversationId) continue;
      this.#shown.delete(shown.request.id);
      shown.taken.abort();
      void this.#show(shown.request);
    }
  }

  #run(): void {
    if (this.#stopped) return;
    const found = ucuProgram(this.#host.paths.home);
    const [program, ...args] = this.#command ?? (found ? [found] : ['']);
    if (!program || !existsSync(program)) return this.#again(this.#restartMs * 12);
    LineProcess.start(program, [...args, 'requests', '--env', CONVERSATION_VARIABLE], {}, {
      label: 'UCU', log: this.#host.log,
      onMessage: event => this.#event(event as UcuEvent),
      onExit: () => {
        this.#process = null;
        // Without UCU nothing it asked is open; what still is comes again with the next snapshot.
        this.#takeAll();
        this.#again(this.#restartMs);
      }
    }).then(started => {
      if (this.#stopped) void started.stop({ terminate: true, graceMs: 1_000 });
      else this.#process = started;
    }, error => {
      this.#host.log('failed', { error: errorText(error) });
      this.#again(this.#restartMs);
    });
  }

  #again(delay: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => this.#run(), delay);
    this.#timer.unref();
  }

  #takeAll(): void {
    const shown = [...this.#shown.values()];
    this.#shown.clear();
    for (const entry of shown) entry.taken.abort();
  }

  #event(event: UcuEvent): void {
    switch (event.type) {
      case 'snapshot': return this.#snapshot(event.requests ?? []);
      // Updated: another card, which takes the old one's place.
      case 'request.opened':
      case 'request.updated': return void this.#show(event.request);
      case 'request.closed': return this.#closed(event);
      case 'request.auto': return void this.#auto(event);
      case 'reply': return void this.#process?.settle(event.id, { value: event });
      // UCU adds kinds of events as it grows.
      default: return;
    }
  }

  #snapshot(requests: WaitingRequest[]): void {
    const open = new Set(requests.map(request => request.id));
    for (const [id, shown] of this.#shown) {
      if (open.has(id)) continue;
      this.#shown.delete(id);
      shown.taken.abort();
    }
    const inOrder = [...requests].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
    for (const request of inOrder) if (!this.#shown.has(request.id)) void this.#show(request);
  }

  /// Puts a request's card where it belongs, in place of any card it had, and passes the answer on.
  async #show(request: WaitingRequest, note?: string): Promise<void> {
    const taken = new AbortController();
    const previous = this.#shown.get(request.id);
    try {
      const asking = this.#askedBy(request.origin);
      // UCU's own card, with nobody here to tell: it is on the Mac's screen already.
      if (!asking && request.source !== 'system') return;
      const shown: Shown = { request, conversationId: asking, taken };
      this.#shown.set(request.id, shown);
      previous?.taken.abort();
      const answer = await this.#host.ask(asking, {
        title: request.title, ...(request.body ? { body: request.body } : {}), choices: request.actions,
        ...(note ? { note } : {}), ...(request.passwordRejected ? { passwordRejected: true } : {}),
        ...(request.hasScreenshot ? { image: { method: 'ucu.screenshot', params: { id: request.id } } } : {})
      }, { signal: taken.signal });
      if (answer && this.#shown.get(request.id) === shown) await this.#answer(shown, answer);
    } catch (error) {
      this.#host.log('ask.failed', { id: request.id, error: errorText(error) });
    }
  }

  /// The conversation a process says it works for, when this Host has it.
  #askedBy(origin: Origin | undefined): string | null {
    const id = origin?.env?.[CONVERSATION_VARIABLE];
    const conversation = id ? this.#host.read.conversation(id) : null;
    return conversation && !conversation.deletedAt ? conversation.id : null;
  }

  async #answer(shown: Shown, answer: RequestAnswer): Promise<void> {
    if (!('choice' in answer)) return;
    const { id } = shown.request;
    const reply = await this.#send({ answer: { id, action: answer.choice, ...(answer.password ? { password: answer.password } : {}) } });
    // Taken, or gone by now: the event that closes it follows.
    if (reply.ok || reply.error === 'expired' || reply.error === 'dialog_gone' || this.#shown.get(id) !== shown) return;
    void this.#show(shown.request, 'UCU 没有接受这个回答，请再试一次');
  }

  #closed(event: Extract<UcuEvent, { type: 'request.closed' }>): void {
    const shown = this.#shown.get(event.id);
    if (!shown) return;
    this.#shown.delete(event.id);
    shown.taken.abort();
    // A call still waiting hears the answer itself; one that returned first is told here.
    if (event.callWaiting !== false || !event.action || !shown.conversationId) return;
    if (event.reason !== 'answered' && event.reason !== 'answered_on_mac') return;
    const conversation = this.#host.read.conversation(shown.conversationId);
    // Stopped by the user, who decides what comes next.
    if (!conversation || conversation.deletedAt || this.#host.read.latestTurn(conversation.id)?.status === 'interrupted') return;
    void this.#host.send({
      requestId: `ucu:${event.id}`, conversationId: conversation.id, delivery: 'queue',
      text: outcome(shown.request, event.action)
    }).catch(error => this.#host.log('wake.failed', { id: event.id, error: errorText(error) }));
  }

  /// UCU filled a password by a rule the user made: nothing to answer, but they are told; in the
  /// conversation that caused it, or, for none, by a notice alone.
  async #auto(event: Extract<UcuEvent, { type: 'request.auto' }>): Promise<void> {
    try {
      const conversationId = this.#askedBy(event.origin);
      const title = '已按规则自动填入密码';
      if (conversationId) {
        this.#host.putItem({
          conversationId, key: `auto:${event.at ?? Date.now()}`, kind: 'x.ucu.auto', status: 'completed',
          data: { display: { title, text: event.title, status: 'info', ...(event.rule ? { detail: `规则：${event.rule}` } : {}) } }
        });
      }
      this.#host.notify({ title, body: event.title, ...(conversationId ? { conversationId } : {}) });
    } catch (error) {
      this.#host.log('auto.failed', { error: errorText(error) });
    }
  }

  /// UCU's reply, or `unavailable` when it is not running or does not answer in time.
  async #send(command: Record<string, unknown>): Promise<Reply> {
    const id = this.#nextCommand++;
    const replied = this.#process?.call<Reply>(id, { id, ...command }, '这条命令', this.#replyTimeoutMs);
    return replied ? replied.catch(() => ({ error: 'unavailable' })) : { error: 'unavailable' };
  }
}

/// What the agent hears: the outcome and nothing of how it came.
function outcome(request: WaitingRequest, action: string): string {
  const label = request.actions.find(entry => entry.id === action)?.label;
  const what = label ? `用户对“${request.title}”选择了“${label}”。` : `用户处理完了“${request.title}”。`;
  return `${what}接着做刚才的事，需要的话再调用一次。`;
}

export default ucu;
