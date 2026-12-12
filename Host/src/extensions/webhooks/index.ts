import { createHmac, randomUUID } from 'node:crypto';
import type { Extension, HostApi, TaskOutcome } from '../../contracts/extensions.ts';
import type { Conversation, Task, RequestData } from '../../contracts/records.ts';
import { HostError, errorText } from '../../contracts/errors.ts';
import { identity } from '../../identity.ts';
import { Attention } from './attention.ts';
import { Live, requestDecisions } from './live.ts';
import { translate } from '../../contracts/language.ts';

/// `live`: the conversations the iPhone's Live Activity follows changed, and no other event said so.
export type WebhookEventType = 'turn.ended' | 'request.opened' | 'notice' | 'attention' | 'live';

/// What the push service gave this Host when it registered itself there: its ID and the secret
/// it signs its events with.
interface Registration {
  url: string;
  id: string;
  secret: string;
}

/// A phone's push key, as the push service keeps it: the digest of a secret it made for itself.
const PHONE_KEY = /^[0-9a-f]{64}$/;

/// Waits before each retry; after the last one the delivery is given up.
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];

export interface WebhookOptions {
  retryDelaysMs?: number[];
  /// How long a changed count waits before it is posted on its own, so a turn's end, which
  /// carries it, goes alone.
  attentionDelayMs?: number;
  /// Where events go: the push service (`identity.pushService`); tests give their own.
  service?: string;
}

const PREVIEW_LENGTH = 300;

/// Posts conversation events to the push service, signed, for the phones paired with this Host.
/// It registers itself there on the first, with no account, and each event names the phones it
/// is for: each tells the Host its push key when it connects (`webhooks.follow`). With no phone
/// nothing is sent. Every delivery is a task, so it survives a restart and retries until the
/// service takes it.
export function webhooks({ retryDelaysMs = RETRY_DELAYS_MS, attentionDelayMs = 2_000, service = identity.pushService }: WebhookOptions = {}): Extension {
  let timer: NodeJS.Timeout | undefined;
  return {
    name: 'webhooks',
    description: '把一轮结束、等待回答等事件签名后发到推送服务，通知你的手机',
    setup(host) {
      // The paired phones' push keys, by device.
      const phones = () => host.state.get<Record<string, string>>('phones') ?? {};
      const keys = () => [...new Set(Object.values(phones()))];
      // `gone`: the last phone was just removed, which the service is still to hear.
      let gone = false;
      let registering: Promise<Registration> | null = null;
      const registration = (url: string): Promise<Registration> => {
        const saved = host.state.get<Registration>('registration');
        if (saved?.url === url) return Promise.resolve(saved);
        registering ??= register(url).then(registered => {
          host.state.set('registration', registered);
          return registered;
        }).finally(() => { registering = null; });
        return registering;
      };
      // Every event says how many conversations on this machine count on the badge, and which the
      // Live Activity follows; a change no event has told is posted by itself.
      const attention = new Attention(host.read.conversations());
      const live = new Live(host.read, () => host.info.name);
      let told = attention.count;
      let toldLive = JSON.stringify(live.items());
      // The machine's own requests still waiting, as the Host says on each change.
      const machinePending = new Set<string>();
      // The requests the phones were told of and that still wait, with their conversation (null for
      // the machine's own). Each event names those settled since the last, so that a phone whose app
      // is not running takes their notifications back.
      const asked = new Map<string, string | null>();
      const closed = (): string[] => {
        const ids = [...asked].filter(([id, conversationId]) => conversationId ? host.read.item(id)?.status !== 'pending' : !machinePending.has(id)).map(([id]) => id);
        for (const id of ids) asked.delete(id);
        return ids;
      };
      const send = (type: WebhookEventType, conversation: Conversation | null, extra: Record<string, unknown> = {}) => {
        if (conversation) {
          attention.track(conversation);
          live.track(conversation);
        }
        told = attention.count;
        const items = live.items();
        toldLive = JSON.stringify(items);
        const settled = closed();
        dispatch(host, service, keys(), type, conversation, { attention: told, live: items, ...settled.length ? { closed: settled } : {}, ...extra }, gone);
      };
      host.method('follow', (params, context) => {
        const device = context.user.kind === 'user' ? context.user.deviceId : null;
        if (!device) throw new HostError('forbidden', '只有配对的设备接收推送');
        const key = String(params.key ?? '');
        if (!PHONE_KEY.test(key)) throw new HostError('invalid', '推送密钥无效');
        const known = phones();
        if (known[device] === key) return {};
        host.state.set('phones', { ...known, [device]: key });
        send('attention', null);
        return {};
      });
      host.on('deviceRevoked', device => {
        const { [device]: key, ...rest } = phones();
        if (!key) return;
        host.state.set('phones', rest);
        gone = true;
        send('attention', null);
        gone = false;
      });
      host.on('conversationsChanged', conversations => {
        for (const conversation of conversations) {
          attention.track(conversation);
          live.track(conversation);
        }
        if ((attention.count === told && JSON.stringify(live.items()) === toldLive) || timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (attention.count !== told) send('attention', null);
          else if (JSON.stringify(live.items()) !== toldLive) send('live', null);
        }, attentionDelayMs);
      });
      host.on('machineRequests', requests => {
        machinePending.clear();
        for (const request of requests) machinePending.add(request.id);
        // Shown on the Lock Screen as one item of the machine's; one opened is told with its
        // notification (`machineRequestOpened`), one answered or gone by itself.
        live.machine(requests);
        if (JSON.stringify(live.items()) === toldLive || timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (attention.count !== told) send('attention', null);
          else if (JSON.stringify(live.items()) !== toldLive) send('live', null);
        }, attentionDelayMs);
      });
      // What an event says of the machine is as of when it is sent, not when it happened: a
      // delivery tried again late put the badge and the Lock Screen back to how they were, and a
      // request answered meanwhile rang again. False: not to be sent.
      // The first try goes at once, as the event left it.
      const current = (event: Record<string, any>, retry: boolean): boolean => {
        if (!retry) return true;
        if (event.type === 'request.opened' && event.request) {
          const open = event.conversation ? host.read.item(event.request.id)?.status === 'pending' : machinePending.has(event.request.id);
          if (!open) return false;
        }
        if ('attention' in event) event.attention = attention.count;
        if ('live' in event) event.live = live.items();
        event.devices = keys();
        // The push service then sets the badge even where the count has not changed since the
        // first try: that try may not have reached the device.
        event.retry = true;
        return true;
      };
      host.tasks.handle('deliver', task => deliver(task, service, registration, retryDelaysMs, host, current));
      host.on('turnEnded', (conversation, turn) => {
        // It still waits for an answer, and the request has told so: this is no end to report.
        if (host.read.pendingRequests(conversation.id).length) return;
        // `quiet`: another conversation's doing that tells the user nothing; `alert`: why its agent
        // asked for the user to be told all the same.
        const ended = { id: turn.id, status: turn.status, failure: turn.failure, quiet: conversation.lastTurnQuiet === true, alert: turn.alert ?? null };
        if (turn.failure?.class !== 'usage_limit') {
          send('turn.ended', conversation, { turn: ended });
          return;
        }
        // `resumes`: whether it goes on by itself once usage comes back, which another extension
        // schedules as it hears of the end; told once every extension has.
        setImmediate(() => {
          const resumes = host.read.openTasks(conversation.id).some(task => task.kind.endsWith('.resume'));
          send('turn.ended', conversation, { turn: { ...ended, resumes } });
        });
      });
      host.on('noticed', (conversation, notice) => send('notice', conversation, { notice }));
      host.on('requestOpened', (conversation, item) => {
        asked.set(item.id, conversation.id);
        send('request.opened', conversation, {
          request: {
            id: item.id, kind: item.data.request, summary: notificationSummary(item),
            from: (item.data.forwardedFrom as { title?: string } | undefined)?.title ?? null,
            decisions: requestDecisions(item),
            // An extension's: its allowing and denying are its own buttons, with nothing more.
            ...item.data.request === 'permission' && item.data.choices ? { choices: true } : {}
          }
        });
      });
      // The machine's own, in no conversation: a system dialog on the Mac no conversation asked.
      host.on('machineRequestOpened', request => {
        machinePending.add(request.id);
        asked.set(request.id, null);
        send('request.opened', null, {
          request: {
            id: request.id, kind: request.data.request, summary: notificationSummary(request), from: null, decisions: requestDecisions(request),
            ...request.data.request === 'permission' && request.data.choices ? { choices: true } : {}
          }
        });
      });
    },
    async stop() {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/// `attention` has no conversation: it only says the machine's count changed. `devices`: the
/// phones to tell; with none, nothing goes, unless the service is still to hear that the last
/// one went.
function dispatch(
  host: HostApi, url: string, devices: string[], type: WebhookEventType, conversation: Conversation | null, extra: Record<string, unknown>,
  gone: boolean
): void {
  if (!devices.length && !gone) return;
  const id = randomUUID();
  const body = JSON.stringify({
    id,
    type,
    occurredAt: new Date().toISOString(),
    host: { id: host.info.id, name: host.info.name },
    ...conversation ? {
      conversation: {
        id: conversation.id, parentId: conversation.parentId, title: conversation.title, agent: conversation.agent,
        preview: conversation.preview.slice(0, PREVIEW_LENGTH), continues: conversation.continues ?? null,
        /// Null for the default; `needs_you` or `off`.
        notifications: conversation.notifications ?? null
      },
      /// Null for a chat.
      project: conversation.kind === 'project' ? { path: conversation.project ?? conversation.cwd, name: host.read.projectName(conversation.project ?? conversation.cwd) } : null
    } : {},
    ...extra,
    ...englishOf(extra),
    devices
  });
  host.tasks.schedule({ kind: 'deliver', key: id, input: { url, body } });
}

async function deliver(
  task: Task, service: string, registration: (url: string) => Promise<Registration>, retryDelaysMs: number[], host: HostApi,
  current: (event: Record<string, any>, retry: boolean) => boolean
): Promise<TaskOutcome> {
  const { url, body: queued } = task.input as { url: string; body: string };
  if (url !== service) return { status: 'failed', error: '推送服务的地址已改' };
  const event = JSON.parse(queued) as Record<string, any>;
  if (!current(event, task.attempts > 1)) return { status: 'done' };
  const body = JSON.stringify(event);
  let error: string;
  try {
    const { id, secret } = await registration(url);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    const response = await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orzen-host': id,
        'x-orzen-timestamp': timestamp,
        'x-orzen-signature': `sha256=${signature}`
      },
      body,
      signal: AbortSignal.timeout(10_000)
    });
    if (response.ok) return { status: 'done' };
    // The target refused this delivery; sending it again would be refused the same way.
    if (response.status < 500) return { status: 'failed', error: `HTTP ${response.status}` };
    error = `HTTP ${response.status}`;
  } catch (cause) {
    error = errorText(cause);
  }
  const delay = retryDelaysMs[task.attempts - 1];
  host.log('failed', { url, attempt: task.attempts, error });
  return delay === undefined ? { status: 'failed', error } : { status: 'retry', at: Date.now() + delay, error };
}

/// The English of what the Host wrote itself for the notification, by its Chinese: an extension's
/// notice, a failure's reason, a request's title. The push service shows it on a phone set to
/// English; what an agent asked goes as it is.
function englishOf(extra: Record<string, unknown>): { english?: Record<string, string> } {
  const { notice, turn, request } = extra as {
    notice?: { title?: string; body?: string }; turn?: { failure?: { message?: string } | null }; request?: { kind?: string; summary?: string };
  };
  const texts = [notice?.title, notice?.body, turn?.failure?.message, request?.kind === 'question' ? undefined : request?.summary];
  const english = Object.fromEntries(texts.flatMap(text => {
    const translated = text ? translate(text) : null;
    return translated ? [[text!, translated]] : [];
  }));
  return Object.keys(english).length ? { english } : {};
}

function notificationSummary(item: { data: Record<string, unknown> | RequestData }): string {
  const data = item.data as Record<string, unknown>;
  if (data.request === 'question') {
    const questions = Array.isArray(data.questions) ? data.questions as { question?: string }[] : [];
    return String(questions[0]?.question ?? '');
  }
  // The push service already says a plan is waiting.
  if (data.request === 'plan') return '';
  return String(data.title ?? data.tool ?? '');
}

/// Asks the push service for an ID and the secret to sign with.
async function register(url: string): Promise<Registration> {
  const response = await fetch(`${url}/v1/hosts`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`注册推送服务：HTTP ${response.status}`);
  const { id, secret } = await response.json() as { id?: unknown; secret?: unknown };
  if (typeof id !== 'string' || typeof secret !== 'string') throw new Error('注册推送服务：回答不对');
  return { url, id, secret };
}

export default webhooks;
