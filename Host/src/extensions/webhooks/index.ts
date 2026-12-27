import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Extension, HostApi, TaskOutcome } from '../../contracts/extensions.ts';
import type { Conversation, Item, MachineRequest, Task } from '../../contracts/records.ts';
import { HostError, errorText } from '../../contracts/errors.ts';
import { identity } from '../../identity.ts';
import { Attention } from './attention.ts';
import { languageOf } from '../../contracts/language.ts';
import { Live, requestDecisions, type LiveItem } from './live.ts';
import { endedTexts, noticeTexts, requestTexts, type Texts } from './notice.ts';
import { LiveSealer, projectId, sealedNotice, type Phone } from './sealed.ts';

export type WebhookEventType = 'turn.ended' | 'request.opened' | 'notice' | 'attention' | 'live';

interface Registration {
  url: string;
  id: string;
  secret: string;
}

/// What waits in the queue to be posted: `event`, which names nothing the user would read; and what
/// the phones show of it, sealed for each only as it is posted, with the keys they have then.
interface Queued {
  url: string;
  event: Record<string, any>;
  texts: Texts | null;
  live: LiveItem[];
}

const PHONE_KEY = /^[0-9a-f]{64}$/;

/// Waits before each retry; after the last one the delivery is given up.
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];

export interface WebhookOptions {
  retryDelaysMs?: number[];
  attentionDelayMs?: number;
  service?: string;
}

export function webhooks({ retryDelaysMs = RETRY_DELAYS_MS, attentionDelayMs = 2_000, service = identity.pushService }: WebhookOptions = {}): Extension {
  let timer: NodeJS.Timeout | undefined;
  return {
    name: 'webhooks',
    description: '把一轮结束、等待回答等事件签名后发到推送服务，通知你的手机',
    setup(host) {
      // By device. A phone that has not connected since this Host was updated is its push key alone.
      const phones = () => Object.fromEntries(Object.entries(host.state.get<Record<string, Phone | string>>('phones') ?? {})
        .map(([device, phone]) => [device, typeof phone === 'string' ? { key: phone } : phone]));
      const followers = () => [...new Map(Object.values(phones()).map(phone => [phone.key, phone])).values()];
      const salt = () => {
        const saved = host.state.get<string>('salt');
        if (saved) return saved;
        const made = randomBytes(32).toString('hex');
        host.state.set('salt', made);
        return made;
      };
      const sealer = new LiveSealer();
      let gone = false;
      let registering: Promise<Registration> | null = null;
      const registration = (url: string): Promise<Registration> => {
        // One for each service it ever posted to: a service lets this Host's id be named by its
        // first registration alone.
        const saved = [host.state.get<Registration | Registration[]>('registration') ?? []].flat();
        const own = saved.find(entry => entry.url === url);
        if (own) return Promise.resolve(own);
        registering ??= register(url).then(registered => {
          host.state.set('registration', [...saved, registered]);
          return registered;
        }).finally(() => { registering = null; });
        return registering;
      };
      const nameOf = (conversation: Conversation) => {
        const path = projectOf(conversation);
        return path && host.read.projectName(path);
      };
      const attention = new Attention(host.read.conversations());
      const live = new Live(host.read, () => host.info.name);
      let told = attention.count;
      let toldLive = JSON.stringify(live.items());
      const machinePending = new Set<string>();
      const asked = new Map<string, string | null>();
      const closed = (): string[] => {
        const ids = [...asked].filter(([id, conversationId]) => conversationId ? host.read.item(id)?.status !== 'pending' : !machinePending.has(id)).map(([id]) => id);
        for (const id of ids) asked.delete(id);
        return ids;
      };
      const send = (type: WebhookEventType, conversation: Conversation | null, extra: Record<string, unknown> = {}, texts: Texts | null = null) => {
        if (conversation) {
          attention.track(conversation);
          live.track(conversation);
        }
        told = attention.count;
        const items = live.items();
        toldLive = JSON.stringify(items);
        const settled = closed();
        // With no phone nothing goes, unless the service is still to hear that the last one went.
        if (!followers().length && !gone) return;
        const id = randomUUID();
        const project = conversation && projectOf(conversation);
        const event = {
          id, type, occurredAt: new Date().toISOString(), host: { id: host.info.id },
          ...conversation ? {
            conversation: { id: conversation.id, parentId: conversation.parentId, continues: conversation.continues ?? null, notifications: conversation.notifications ?? null },
            project: project ? { path: projectId(salt(), project) } : null
          } : {},
          attention: told, ...settled.length ? { closed: settled } : {}, ...extra
        };
        host.tasks.schedule({ kind: 'deliver', key: id, input: { url: service, event, texts, live: items } satisfies Queued });
      };
      host.method('follow', (params, context) => {
        const device = context.user.kind === 'user' ? context.user.deviceId : null;
        // Checked again: what a device sent before it was taken out can come after.
        if (!device || !host.read.devices().includes(device)) throw new HostError('forbidden', '只有配对的设备接收推送');
        const key = String(params.key ?? '');
        if (!PHONE_KEY.test(key)) throw new HostError('invalid', '推送密钥无效');
        const seal = params.seal === undefined ? undefined : String(params.seal);
        if (seal !== undefined && !PHONE_KEY.test(seal)) throw new HostError('invalid', '推送密钥无效');
        const phone: Phone = { key, ...seal ? { seal } : {}, language: languageOf(params.language) };
        const known = phones();
        if (JSON.stringify(known[device]) === JSON.stringify(phone)) return {};
        host.state.set('phones', { ...known, [device]: phone });
        send('attention', null);
        return {};
      });
      const keepKnown = () => {
        const known = new Set(host.read.devices());
        const all = Object.entries(phones());
        const rest = all.filter(([device]) => known.has(device));
        if (rest.length === all.length) return;
        host.state.set('phones', Object.fromEntries(rest));
        gone = true;
        send('attention', null);
        gone = false;
      };
      host.on('deviceRevoked', keepKnown);
      // One taken out while this extension was off.
      keepKnown();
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
      const current = (queued: Queued, retry: boolean): boolean => {
        if (!retry) return true;
        const { event } = queued;
        if (event.type === 'request.opened') {
          const open = event.conversation ? host.read.item(event.request.id)?.status === 'pending' : machinePending.has(event.request.id);
          if (!open) return false;
        }
        event.attention = attention.count;
        event.retry = true;
        queued.live = live.items();
        return true;
      };
      const posted = ({ event, texts, live: items }: Queued): string => {
        const told = followers();
        const about = { host: host.info.id, conversation: event.conversation?.id ?? '', kind: event.type, request: event.request?.id ?? '' };
        const lives = sealer.seal(host.info.id, items, told);
        const sealed = Object.fromEntries(told.flatMap(({ key, seal, language = 'zh' }) => seal
          ? [[key, { ...texts ? { notice: sealedNotice(seal, about, texts[language]) } : {}, live: lives[key] }]] : []));
        return JSON.stringify({ ...event, live: items.map(item => bareLive(item, salt)), devices: told.map(phone => phone.key), sealed });
      };
      host.tasks.handle('deliver', task => deliver(task, service, registration, retryDelaysMs, host, queued =>
        current(queued, task.attempts > 1) ? posted(queued) : null));
      host.on('turnEnded', (conversation, turn) => {
        if (host.read.pendingRequests(conversation.id).length) return;
        // A turn the Host's restart cut goes on by itself: nothing to tell.
        const quiet = conversation.lastTurnQuiet === true || turn.failure?.class === 'host_restart';
        const ended = { id: turn.id, status: turn.status, quiet, alert: Boolean(conversation.lastTurnAlert) };
        const tell = (resumes: boolean) => send('turn.ended', conversation, { turn: ended },
          endedTexts(turn.status === 'failed' ? turn.failure : null, resumes, conversation, nameOf(conversation), host.info.name));
        if (turn.failure?.class !== 'usage_limit') tell(false);
        else setImmediate(() => tell(host.read.openTasks(conversation.id).some(task => task.kind.endsWith('.resume'))));
      });
      host.on('noticed', (conversation, notice) => send('notice', conversation, {}, noticeTexts(notice, conversation, nameOf(conversation), host.info.name)));
      host.on('requestOpened', (conversation, item) => {
        asked.set(item.id, conversation.id);
        send('request.opened', conversation, { request: bareRequest(item) }, requestTexts(item, conversation, nameOf(conversation), host.info.name));
      });
      host.on('machineRequestOpened', request => {
        machinePending.add(request.id);
        asked.set(request.id, null);
        send('request.opened', null, { request: bareRequest(request) }, requestTexts(request, null, null, host.info.name));
      });
    },
    async stop() {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

const projectOf = (conversation: Conversation) => conversation.kind === 'project' ? conversation.project ?? conversation.cwd : null;

function bareRequest(item: Item | MachineRequest): Record<string, unknown> {
  const data = item.data as Record<string, unknown>;
  return {
    id: item.id, kind: data.request, from: Boolean((data.forwardedFrom as { title?: string } | undefined)?.title), decisions: requestDecisions(item),
    ...data.request === 'permission' && data.choices ? { choices: true } : {}
  };
}

/// An item as the push service orders it and works out its timer and buttons.
function bareLive({ id, project, state, startedAt, endedAt, requests, machine }: LiveItem, salt: () => string): Record<string, unknown> {
  return {
    id, project: project && projectId(salt(), project), state, startedAt, endedAt, ...machine ? { machine } : {},
    ...requests?.length ? { requests: requests.slice(0, 1).map(({ id, conversation, kind, decisions }) => ({ id, conversation, kind, decisions })) } : {}
  };
}

async function deliver(
  task: Task, service: string, registration: (url: string) => Promise<Registration>, retryDelaysMs: number[], host: HostApi,
  bodyOf: (queued: Queued) => string | null
): Promise<TaskOutcome> {
  const queued = task.input as Queued;
  const { url } = queued;
  if (url !== service) return { status: 'failed', error: '推送服务的地址已改' };
  // Queued before this Host sealed what it posts: it holds what is not to go out.
  if (!queued.event) return { status: 'done' };
  const body = bodyOf(queued);
  if (body === null) return { status: 'done' };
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
    if (response.status < 500) return { status: 'failed', error: `HTTP ${response.status}` };
    error = `HTTP ${response.status}`;
  } catch (cause) {
    error = errorText(cause);
  }
  const delay = retryDelaysMs[task.attempts - 1];
  host.log('failed', { url, attempt: task.attempts, error });
  return delay === undefined ? { status: 'failed', error } : { status: 'retry', at: Date.now() + delay, error };
}

async function register(url: string): Promise<Registration> {
  const response = await fetch(`${url}/v1/hosts`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`注册推送服务：HTTP ${response.status}`);
  const { id, secret } = await response.json() as { id?: unknown; secret?: unknown };
  if (typeof id !== 'string' || typeof secret !== 'string') throw new Error('注册推送服务：回答不对');
  return { url, id, secret };
}

export default webhooks;
