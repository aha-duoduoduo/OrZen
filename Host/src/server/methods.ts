import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import type { AgentDriver } from '../contracts/agents.ts';
import type { HostInfo, MethodHandler, NewConversation } from '../contracts/extensions.ts';
import { optional } from '../contracts/extensions.ts';
import type { RequestAnswer, Sender } from '../contracts/records.ts';
import type { AgentOptions } from '../core/agent-options.ts';
import type { ModelChoices } from '../core/model-choice.ts';
import { detectAgents } from '../core/agent-detect.ts';
import type { ExtensionHost } from '../core/extensions.ts';
import type { ConversationPatch, ConversationService } from '../core/service.ts';
import type { TaskRunner } from '../core/tasks.ts';
import type { Store } from '../store/store.ts';
import { languageOf, type Language } from '../contracts/language.ts';
import { knownOutline, lastOf, readSections, sectionMethods, wireOutline } from './sections.ts';
import { wireItem, wireTask } from './wire.ts';
import { HostError } from '../contracts/errors.ts';
import type { Access, Devices } from './devices.ts';
import type { Invites } from './invites.ts';
import { effectiveTurns } from '../core/transitions/index.ts';
import type { Updates } from './updates.ts';
import type { Machines } from './machines/network.ts';
import type { Installs } from './machines/install.ts';
import type { Handover, Signed } from '../contracts/machines.ts';

const WINDOW = 60;
const MAX_WINDOW = 500;
const MAX_DELTA_ITEMS = 500;

export interface ConnectionState {
  readonly id: string;
  subscribed: boolean;
  readonly watching: Set<string>;
  client: string | null;
  language: Language;
  readonly access: Access;
}

export type Method = (params: Record<string, unknown>, connection: ConnectionState) => unknown;

export interface MethodDependencies {
  info: HostInfo;
  store: Store;
  service: ConversationService;
  agents: Map<string, AgentDriver>;
  agentOptions: AgentOptions;
  modelChoices: ModelChoices;
  /// Told after agents are listed otherwise than before, so apps read them again.
  agentsChanged: () => void;
  extensions: ExtensionHost;
  tasks: TaskRunner;
  devices: Devices;
  invites: Invites;
  machines: Machines;
  installs: Installs;
  updates: Updates;
  chatRoot: string;
  rename: (name: string) => HostInfo;
}

function unlessKnown(params: Record<string, unknown>, answer: object): object {
  if (typeof params.known !== 'string') return answer;
  const tag = createHash('sha256').update(JSON.stringify(answer)).digest('base64url').slice(0, 22);
  return params.known === tag ? { tag, unchanged: true } : { ...answer, tag };
}

export class Methods {
  #kernel: Record<string, Method>;
  #extensions: Map<string, MethodHandler>;

  constructor(dependencies: MethodDependencies) {
    this.#kernel = kernelMethods(dependencies, () => this.names());
    this.#extensions = dependencies.extensions.methods;
  }

  names(): string[] {
    return [...Object.keys(this.#kernel), ...this.#extensions.keys()];
  }

  resolve(name: string): Method | null {
    const kernel = Object.hasOwn(this.#kernel, name) ? this.#kernel[name] : undefined;
    if (kernel) return kernel;
    const extension = this.#extensions.get(name);
    return extension ? (params, connection) => extension(params, { connectionId: connection.id, user: userOf(connection) }) : null;
  }
}

function kernelMethods(
  { info, store, service, agents, agentOptions, modelChoices, agentsChanged, extensions, tasks, devices, invites, machines, installs, updates, chatRoot, rename }: MethodDependencies,
  names: () => string[]
): Record<string, Method> {
  const user = userOf;
  const owner = (connection: ConnectionState) => {
    if (connection.access.kind !== 'owner' && connection.access.kind !== 'device') throw new HostError('forbidden', '只有主人的设备可以管理设备与扩展');
  };
  // A Host with no owner token takes any connection as the owner's, one through its tunnel too:
  // it hands out no new machine's owner token and makes no command.
  const installer = (connection: ConnectionState) => {
    owner(connection);
    if (connection.access.kind === 'owner' && devices.open) throw new HostError('forbidden', '这台主机没有主令牌，不能经它安装新主机');
  };
  return {
    hello: (params, connection) => {
      connection.language = languageOf(params.language);
      if (connection.access.kind === 'owner' && typeof params.client === 'string' && params.client.trim()) {
        connection.client = params.client.trim().slice(0, 120);
      }
      return {
        host: info, seq: store.seq, methods: names(),
        update: updates.last(), updates: updates.available, latest: updates.latest(),
        ...(connection.access.kind === 'device' ? { device: connection.access.device.id } : {})
      };
    },

    'host.update': () => updates.start(),

    'host.updateStatus': () => updates.status(),

    'host.latest': () => ({ latest: updates.latest() }),

    'devices.list': (_params, connection) => {
      owner(connection);
      return { devices: devices.list() };
    },

    'devices.invite': (params, connection) => {
      owner(connection);
      return invites.deposit(params.id, params.blob);
    },

    'host.rename': (params, connection) => {
      owner(connection);
      const name = string(params.name, 'name').trim();
      if (!name || name.length > 60) throw new HostError('invalid', '名字要有 1 到 60 个字');
      return rename(name);
    },

    'machines.state': (_params, connection) => {
      owner(connection);
      return machines.state();
    },

    'machines.enroll': (params, connection) => {
      owner(connection);
      return machines.enroll(string(params.owner, 'owner'), signed(params.certificate, 'certificate'), params.machines);
    },

    'machines.install': (params, connection) => {
      installer(connection);
      if (params.id === undefined) return installs.prepare(params.name);
      installs.rename(params.id, params.name);
      return null;
    },

    'machines.installCancel': (params, connection) => {
      installer(connection);
      installs.cancel(params.id);
      return null;
    },

    'machines.installStatus': (params, connection) => {
      installer(connection);
      return installs.status(params.id);
    },

    'machines.installs': (_params, connection) => {
      installer(connection);
      return { installs: installs.pending() };
    },

    'machines.handover': (params, connection) => {
      owner(connection);
      const handover = params.handover as Partial<Handover> | null;
      if (typeof handover?.countersignature !== 'string') throw new HostError('invalid', '缺少参数 handover');
      return machines.handover({ ...signed(handover, 'handover'), countersignature: handover.countersignature }, params.machines);
    },

    'machines.revoke': (params, connection) => {
      owner(connection);
      machines.revoke(signed(params.revocation, 'revocation'));
      return machines.state();
    },

    'agents.list': async params => unlessKnown(params, { agents: (await modelChoices.statuses()).map(status => {
      const options = agentOptions.describe(status.id);
      return options.length ? { ...status, options } : status;
    }) }),

    'agents.models': params => modelChoices.read(string(params.agent, 'agent')),

    'agents.setModels': (params, connection) => {
      owner(connection);
      modelChoices.save(string(params.agent, 'agent'), params);
      agentsChanged();
      return {};
    },

    'agents.detect': () => detectAgents(agents, homedir()),

    'agents.configure': (params, connection) => {
      owner(connection);
      const values = params.values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new HostError('invalid', '缺少参数 values');
      const agent = string(params.agent, 'agent');
      agentOptions.configure(agent, values as Record<string, unknown>);
      return { options: agentOptions.describe(agent) };
    },

    'extensions.list': () => ({ extensions: extensions.list() }),

    'extensions.enable': async (params, connection) => {
      owner(connection);
      await extensions.setEnabled(string(params.name, 'name'), true);
      return { extensions: extensions.list() };
    },

    'extensions.disable': async (params, connection) => {
      owner(connection);
      await extensions.setEnabled(string(params.name, 'name'), false);
      return { extensions: extensions.list() };
    },

    'extensions.configure': (params, connection) => {
      owner(connection);
      const values = params.values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new HostError('invalid', '缺少参数 values');
      extensions.configure(string(params.name, 'name'), values as Record<string, unknown>);
      return { extensions: extensions.list() };
    },

    'agents.commands': async params => {
      const id = string(params.agent, 'agent');
      const driver = agents.get(id);
      if (!driver) throw new HostError('not_found', `没有 ${id} 这个 Agent`);
      if (!driver.commands) return { commands: (await driver.status()).commands };
      const cwd = optional(params.cwd);
      if (!cwd) mkdirSync(chatRoot, { recursive: true });
      return { commands: await driver.commands(cwd ?? chatRoot) };
    },

    sync: (params, connection) => {
      const since = integer(params.since, 0);
      const seq = store.seq;
      connection.subscribed = true;
      const conversations = store.conversations({ since });
      return { seq, conversations: params.previews === false ? conversations.map(({ preview: _, ...rest }) => rest) : conversations };
    },

    ...sectionMethods(store),

    'conversation.open': params => openConversation(store, params),

    'conversation.watch': (params, connection) => {
      connection.watching.add(string(params.id, 'id'));
      return openConversation(store, params);
    },

    'conversation.unwatch': (params, connection) => {
      connection.watching.delete(string(params.id, 'id'));
      return null;
    },

    'conversation.history': params => {
      const id = string(params.id, 'id');
      const items = store.itemsBefore(id, integer(params.before, 0), Math.min(integer(params.limit, WINDOW), MAX_WINDOW));
      const turns = [...new Set(items.map(item => item.turnId))].flatMap(turnId => (turnId && store.turn(turnId)) || []);
      return { items: items.map(wireItem), turns, hasMoreBefore: items.length > 0 && store.itemsBefore(id, items[0]!.position, 1).length > 0 };
    },

    'conversation.update': params => service.update(string(params.id, 'id'), conversationPatch(params)),

    'conversation.move': params => service.move(string(params.id, 'id'), string(params.cwd, 'cwd')),

    'project.delete': params => service.deleteProject(string(params.cwd, 'cwd')),

    'conversation.rewindPreview': params => {
      const id = string(params.id, 'id');
      const target = store.turn(string(params.turnId, 'turnId'));
      if (!target || target.conversationId !== id) throw new HostError('not_found', '轮次不存在');
      if (target.reverted) throw new HostError('invalid', '这一轮已经回退');
      return { turns: effectiveTurns(store.conversationTurns(id)).filter(turn => turn.position >= target.position)
        .map(turn => ({ id: turn.id, text: turn.input.text, createdAt: turn.createdAt })) };
    },

    'conversation.rewind': (params, connection) => service.rewind(
      string(params.id, 'id'), string(params.turnId, 'turnId'), user(connection),
      typeof params.text === 'string' ? { text: params.text, ...(Array.isArray(params.attachmentIds) ? { attachmentIds: params.attachmentIds.map(String) } : {}) } : undefined
    ),

    'conversation.fork': params => service.fork(
      string(params.id, 'id'), string(params.throughTurnId, 'throughTurnId'), optional(params.title) ?? undefined
    ),

    'conversation.delete': async params => {
      await service.delete(string(params.id, 'id'));
      return null;
    },

    'conversation.archived': params => {
      // At least one: a page of none would always have more.
      const limit = Math.max(1, Math.min(integer(params.limit, 50), 200));
      const conversations = store.archivedConversations(optional(params.before) ?? null, limit);
      return unlessKnown(params, { conversations, hasMore: conversations.length === limit });
    },

    'message.send': (params, connection) => service.send({
      requestId: string(params.requestId, 'requestId'),
      conversationId: optional(params.conversationId),
      create: (params.create ?? null) as NewConversation | null,
      text: String(params.text ?? ''),
      attachmentIds: Array.isArray(params.attachmentIds) ? params.attachmentIds.map(String) : [],
      delivery: (params.delivery ?? 'auto') as 'auto' | 'queue' | 'steer',
      from: user(connection),
      answerWhenRecorded: true
    }),

    'turn.interrupt': async (params, connection) => {
      await service.interrupt(string(params.conversationId, 'conversationId'), user(connection));
      return null;
    },

    'requests.list': () => ({ requests: service.machineRequests() }),

    'request.respond': (params, connection) => {
      service.respond(string(params.itemId, 'itemId'), params.answer as RequestAnswer, user(connection));
      return null;
    },

    'attachments.hold': params => {
      if (!Array.isArray(params.ids) || params.ids.length > 100) throw new HostError('invalid', 'ids 必须是至多 100 个附件编号');
      store.holdAttachments(params.ids.map(String), new Date());
      return null;
    },

    'queue.remove': async params => {
      await service.removeQueued(string(params.turnId, 'turnId'));
      return null;
    },

    'queue.resume': async params => {
      await service.resumeQueue(string(params.conversationId, 'conversationId'));
      return null;
    },

    'item.get': params => {
      const item = store.item(string(params.id, 'id'));
      if (!item) throw new HostError('not_found', '条目不存在');
      return { item };
    },

    'task.cancel': params => {
      tasks.cancel(string(params.id, 'id'));
      return null;
    }
  };
}

/// A conversation's state for a client: the changes after `since` when they are no more than what
/// it opens with, otherwise the latest window of items. All 450 changes of a phone some days away
/// were 1.7 MB, over a minute on a slow relay; what it opens with is at most two sections.
/// With `known` (what the app has of the outline, empty for none), what changed of it comes too,
/// and a window is whole sections rather than items (`sections.ts`). A conversation whose sections
/// are still to be made opens by items, and the app asks for the outline next.
function openConversation(store: Store, params: Record<string, unknown>) {
  const id = string(params.id, 'id');
  const conversation = store.conversation(id);
  if (!conversation) throw new HostError('not_found', '对话不存在');
  const seq = store.seq;
  const since = integer(params.since, 0);
  const known = knownOutline(params.known);
  const outline = known && store.sections.outline(id, seq, known);
  const last = outline && lastOf(outline.keep ? store.sections.outline(id, seq)!.sections : outline.sections);
  if (since > 0 && !(known?.epoch === '' && outline?.sections.length)) {
    const most = last?.length ? last.reduce((total, section) => total + section.items, 0) : MAX_DELTA_ITEMS;
    const items = store.itemsSince(id, since, most + 1);
    if (items.length <= most) {
      return {
        seq, mode: 'delta', conversation, items: items.map(wireItem),
        turns: store.turnsSince(id, since), tasks: store.tasksSince(id, since).map(wireTask), ...(outline ? { outline: wireOutline(outline) } : {})
      };
    }
  }
  if (outline && last) {
    const held = new Set<string>();
    const sections = readSections(store, id, last);
    for (const section of sections) for (const item of section.items) held.add(item.id);
    return {
      seq, mode: 'window', conversation, items: [], turns: store.openTurns(id), outline: wireOutline(outline), sections,
      requests: store.pendingRequests(id).filter(request => !held.has(request.id)).map(wireItem), tasks: store.openTasks(id).map(wireTask)
    };
  }
  const items = store.recentItems(id, Math.min(integer(params.limit, WINDOW), MAX_WINDOW));
  const first = items[0];
  const turns = new Map([...store.recentTurns(id, 20), ...store.openTurns(id)].map(turn => [turn.id, turn]));
  return {
    seq, mode: 'window', conversation, items: items.map(wireItem),
    turns: [...turns.values()].sort((a, b) => a.position - b.position),
    // Pending requests stay answerable even when they are older than the window.
    requests: store.pendingRequests(id).filter(request => !items.some(item => item.id === request.id)).map(wireItem),
    tasks: store.openTasks(id).map(wireTask),
    hasMoreBefore: first ? store.itemsBefore(id, first.position, 1).length > 0 : false
  };
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new HostError('invalid', `缺少参数 ${name}`);
  return value;
}

function signed(value: unknown, name: string): Signed {
  const entry = value as Partial<Signed> | null;
  if (typeof entry?.payload !== 'string' || typeof entry.signature !== 'string') throw new HostError('invalid', `缺少参数 ${name}`);
  return { payload: entry.payload, signature: entry.signature };
}

function conversationPatch(params: Record<string, unknown>): ConversationPatch {
  const patch: Record<string, unknown> = {};
  const take = (key: keyof ConversationPatch, fits: (value: unknown) => boolean, what: string) => {
    if (params[key] === undefined) return;
    if (!fits(params[key])) throw new HostError('invalid', `${key} 应为${what}`);
    patch[key] = params[key];
  };
  const text = (value: unknown) => typeof value === 'string';
  const textOrNull = (value: unknown) => value === null || typeof value === 'string';
  const yesOrNo = (value: unknown) => typeof value === 'boolean';
  take('title', text, '文字');
  for (const key of ['pinned', 'archived', 'read', 'fast'] as const) take(key, yesOrNo, '是或否');
  for (const key of ['agent', 'forAgent'] as const) take(key, value => typeof value === 'string' && value !== '', ' Agent 的编号');
  for (const key of ['model', 'effort', 'permissionMode'] as const) take(key, textOrNull, '文字或空');
  take('compactAt', value => value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0), '不小于 0 的整数或空');
  take('notifications', text, '文字');
  return patch as ConversationPatch;
}

function integer(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function userOf(connection: ConnectionState): Sender {
  return {
    kind: 'user', client: connection.client,
    ...(connection.access.kind === 'device' ? { deviceId: connection.access.device.id } : {})
  };
}
