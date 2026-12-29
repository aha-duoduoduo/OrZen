import { randomUUID } from 'node:crypto';
import * as transitions from './transitions/index.ts';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { HostApi, HostEvents, HostReader, SendInput, SessionOf, SessionOpenContext, EndWorkContext, TurnStartContext } from '../contracts/extensions.ts';
import type { AttachmentRef, Conversation, Sender } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import { agentStatuses, programHere } from './agent-options.ts';
import { sessionAgent, type AgentDriver } from '../contracts/agents.ts';
import type { ExtensionHost, ExtensionHostOptions, Hook } from './extensions.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import { mimeType } from '../contracts/media-types.ts';


export function hostApi(name: string, extensions: ExtensionHost, options: ExtensionHostOptions, undoable: (undo: () => void) => void): HostApi {
  const { store, attachments, service, tasks, events, agents, modelChoices, info, log, paths } = options;
  const prefix = `${name}.`;
  const network = () => {
    if (!extensions.machines) throw new HostError('unsupported', '主机之间的连接还没有准备好');
    return extensions.machines;
  };
  const register = <T>(list: Hook<T, unknown>[], hook: Hook<T, unknown>) => {
    list.push(hook);
    undoable(() => list.splice(list.indexOf(hook), 1));
  };
  const read: HostReader = {
    conversation: id => store.conversation(id),
    requireConversation: id => {
      const found = typeof id === 'string' ? store.conversation(id) : null;
      if (!found) throw new HostError('not_found', '对话不存在');
      return found;
    },
    conversations: options => store.conversations(options),
    conversationCatalog: () => store.conversationCatalog(),
    conversationIds: () => store.conversationIds(),
    devices: () => store.states<{ id: string }>('host', 'devices').map(device => device.id),
    firstMessage: id => store.firstMessage(id),
    conversationEvidence: id => store.conversationEvidence(id),
    turn: id => store.turn(id),
    thread: id => store.thread(id),
    latestTurn: conversationId => store.latestTurn(conversationId),
    runningTurn: conversationId => store.runningTurn(conversationId),
    item: id => store.item(id),
    recentItems: (conversationId, limit) => store.recentItems(conversationId, limit),
    itemsAfter: (conversationId, position, limit) => store.itemsAfter(conversationId, position, limit),
    pendingRequests: conversationId => store.pendingRequests(conversationId),
    awaitingItems: conversationId => store.awaitingItems(conversationId),
    children: parentId => store.children(parentId),
    turns: (afterId, limit) => store.turnsAfter(afterId, limit),
    conversationTurns: conversationId => store.conversationTurns(conversationId),
    turnItems: (turnId, kind) => store.turnItems(turnId, kind),
    nextTaskDue: () => store.nextScheduled(),
    searchStretch: (text, below, span, only) => store.searchStretch(text, below, span, only),
    task: id => store.task(id),
    openTasks: conversationId => store.openTasks(conversationId),
    backgroundTasks: conversationId => service.backgroundTasks(conversationId),
    projectName: cwd => extensions.projectName(cwd) || basename(cwd)
  };
  /// The agent of a conversation's session, where one is given.
  const sessionDriver = async (agent: string, { conversationId, threadId }: SessionOf = {}): Promise<AgentDriver | undefined> => {
    const driver = agents.get(agent);
    const thread = !driver ? null : threadId ? store.thread(threadId) : conversationId ? store.latestThread(conversationId, agent) : null;
    if (threadId && thread?.agent !== agent) throw new HostError('not_found', `没有这个 ${driver?.name ?? agent} 会话`);
    return driver && thread ? sessionAgent(driver, thread.state) : driver;
  };
  return {
    name,
    info,
    log: (event, details) => log(`${name}.${event}`, details),
    read,
    agents: () => modelChoices.statuses(),
    limits: async (agent, { conversationId, threadId, ...options } = {}) => {
      const limits = (await (await sessionDriver(agent, { conversationId, threadId }))?.limits?.(options)) ?? null;
      if (limits && !conversationId && !threadId) events.emit('limits', agent, limits);
      return limits;
    },
    resetLimits: async (agent, reset, session) => {
      const driver = await sessionDriver(agent, session);
      if (!driver?.resetLimits) throw new HostError('unsupported', `${driver?.name ?? agent} 没有可用的额度重置`);
      return driver.resetLimits(reset);
    },
    rulesFile: async agent => (await agents.get(agent)?.rulesFile?.()) ?? null,
    sessionInstructions: context => extensions.sessionInstructions(context, name),
    queryResets: agent => {
      const driver = agents.get(agent);
      if (!driver?.queryResets) throw new HostError('unsupported', `${driver?.name ?? agent} 不用单独查询重置`);
      return driver.queryResets();
    },
    login: async agent => (await agents.get(agent)?.login?.()) ?? null,
    startLogin: agent => {
      const driver = agents.get(agent);
      if (!driver?.startLogin) throw new HostError('unsupported', `${driver?.name ?? agent} 不能在这里登录`);
      return driver.startLogin();
    },
    nativeConfigs: async () => {
      const installed = new Set((await agentStatuses(agents)).filter(status => status.installed).map(status => status.id));
      // Those whose program is here: one only borrowed from another machine uses that one's.
      const here = await Promise.all([...agents.values()].map(async driver => driver.program ? programHere(driver) : installed.has(driver.id)));
      return [...agents.values()].filter((driver, index) => driver.nativeConfig && here[index])
        .map(driver => ({ agent: driver.id, name: driver.name, config: driver.nativeConfig! }));
    },
    agentPrograms: async () => {
      await Promise.all([...agents.values()].map(driver => (driver.program ? null : driver.status().catch(() => null))));
      return [...agents.values()].flatMap(driver => (driver.program ? [{ id: driver.id, name: driver.name, program: driver.program }] : []));
    },
    agentCapabilities: async agent => {
      const driver = agents.get(agent);
      if (!driver) return {};
      if (!driver.program && !Object.keys(driver.capabilities).length) await driver.status().catch(() => null);
      return { ...driver.capabilities };
    },
    agentDirectory: async agent => (await agents.get(agent)?.directory?.()) ?? null,
    agentMemory: async (cwd, session) => {
      for (const driver of agents.values()) {
        const folder = await driver.memoryFolder?.(cwd).catch(() => null);
        if (folder) return { agent: driver.id, folder, itself: (driver.id === session?.agent ? driver.readsMemory?.(session.state) : driver.readsMemory?.()) ?? true };
      }
      return null;
    },
    generate: async (agent, input) => {
      const driver = agents.get(agent);
      if (!driver?.generate) throw new HostError('unsupported', `${agent} 不能单独生成文字`);
      const status = await driver.status();
      if (!status.available) throw new HostError('unsupported', status.reason ?? `${driver.name} 当前不可用`);
      return driver.generate(input);
    },
    agentUpdated: agent => agents.get(agent)?.updated?.(),
    contextLimit: async (agent, model, cwd) => (await agents.get(agent)?.contextLimit?.(model, cwd)) ?? null,
    compactionSummary: async (agent, nativeId, cwd, { state, ...options } = {}) => {
      const found = agents.get(agent);
      if (!found) return null;
      if (!found.compactionSummary) await found.status().catch(() => null);
      return (await (await sessionAgent(found, state)).compactionSummary?.(nativeId, cwd, options)) ?? null;
    },
    setTitle: (conversationId, title, options) => service.setGeneratedTitle(conversationId, title, options?.replacing),
    renameConversation: (conversationId, title, expected) => service.update(conversationId, { title }, expected),
    importedMetadata: async imported => {
      if (imported.metadata) return imported.metadata;
      return await agents.get(imported.agent)?.sessionMetadata?.(imported.nativeId).catch(() => null) ?? null;
    },
    alertTurn: (conversationId, reason) => service.alertTurn(conversationId, reason),
    quietTurn: (conversationId, meta) => service.changeRunningTurn(conversationId, (tx, turnId) => transitions.quietTurn(tx, turnId, name, meta)),
    noAnswer: conversationId => service.changeRunningTurn(conversationId, (tx, turnId) =>
      transitions.noAnswer(tx, turnId, Boolean(agents.get(read.turn(turnId)?.agent ?? '')?.capabilities.tellsRead))),
    answeredTo: (turnId, to) => service.changeTurn(tx => transitions.setAnsweredTo(tx, turnId, to)),
    nativeSessions: async (agent, options) => {
      const driver = agents.get(agent);
      if (!driver) throw new HostError('not_found', `没有 ${agent} 这个 Agent`);
      if (!driver.listSessions) throw new HostError('unsupported', `${agent} 不能列出会话`);
      return (await driver.listSessions(options)).map(entry => {
        const imported = store.holdsNativeSession(agent, entry.nativeId);
        const previous = imported && driver.historyAttachments ? store.importedConversation(agent, entry.nativeId) : null;
        return { ...entry, imported, ...(previous && !previous.imported?.media ? { repairable: true as const } : {}) };
      });
    },
    importSession: (agent, nativeId, options) => service.importSession(agent, nativeId, options.chatRoots, options.cwd, options.archived, options.chatFolders, options.repair, options.signal, options.existing),
    compactAt: conversationId => service.compactAt(read.requireConversation(conversationId)),
    idleCompactAfter: conversationId => service.idleCompactAfter(read.requireConversation(conversationId)),
    compact: async (conversationId, options = {}) => {
      const conversation = read.requireConversation(conversationId);
      // One with no turn of its own yet would take the command as a message (Antigravity 1.5.18).
      const thread = store.latestThread(conversationId, conversation.agent);
      if (!thread?.nativeId || !store.conversationTurns(conversationId).some(turn => turn.threadId === thread.id && turn.status === 'completed')) {
        throw new HostError('unsupported', '这个对话还没有可以压缩的内容');
      }
      const keep = options.instructions?.trim();
      return service.send({
        requestId: randomUUID(), conversationId, text: keep ? `/compact ${keep}` : '/compact', delivery: 'queue', quiet: true,
        from: options.asAgent ? agentSender(store, options.asAgent) : { kind: 'extension', name },
        origin: { kind: 'extension', name }, ext: options.meta === undefined ? {} : { [name]: options.meta }
      });
    },
    send: input => service.send({
      ...input,
      from: input.asUser?.kind === 'user' ? input.asUser : input.asAgent ? agentSender(store, input.asAgent) : { kind: 'extension', name },
      origin: { kind: 'extension', name, ...roleOf(input) },
      ext: input.meta === undefined ? {} : { [name]: input.meta }
    }),
    createConversation: (input, title) => service.createConversation(input, title, { kind: 'extension', name }),
    interrupt: (conversationId, options) => service.interrupt(conversationId, { kind: 'extension', name }, options),
    removeQueued: turnId => service.removeQueued(turnId),
    endWork: (conversationId, turns, when) => service.endWork(conversationId, turns, when),
    rewind: (conversationId, turnId, by, options = {}) => service.rewind(conversationId, turnId, by, options.message, options.first),
    move: (conversationId, cwd, expectedCwd) => service.move(conversationId, cwd, expectedCwd),
    delete: conversationId => service.delete(conversationId),
    archive: (conversationId, archived) => service.update(conversationId, { archived }),
    setAgentSettings: (conversationId, settings) => service.update(conversationId, settings),
    attachmentPath: id => attachments.get(id)?.path ?? null,
    saveAttachment: async file => {
      const saved = await attachments.save({ name: file.name, mimeType: file.mimeType ?? mimeType(file.name), conversationId: null, body: file.body });
      const short = file.size !== undefined && saved.size !== file.size;
      if (short || (file.sha256 !== undefined && saved.sha256 !== file.sha256)) {
        await attachments.remove(saved.id);
        throw new HostError('conflict', short ? `${file.name} 没有传完整（${saved.size} 字节，应为 ${file.size}）` : `${file.name} 的内容和原文件对不上`);
      }
      return visibleRef(saved);
    },
    discardAttachment: id => attachments.remove(id),
    exportConversation: conversationId => service.exportConversation(conversationId),
    settleExport: (conversationId, moved) => service.settleExport(conversationId, moved),
    receiveConversation: async (exported, place, readAttachment) => {
      const top = exported.conversations[0];
      if (!top) throw new HostError('invalid', '没有对话');
      for (const ref of exported.attachments) {
        if (attachments.get(ref.id)) continue;
        const saved = await attachments.save({ id: ref.id, name: ref.name, mimeType: ref.mimeType, conversationId: top.id, body: await readAttachment(ref) });
        // One that broke off on the way is not kept as if whole.
        if (saved.size !== ref.size) {
          await attachments.remove(saved.id);
          throw new HostError('conflict', `附件 ${ref.name} 没有传完整（${saved.size}，应为 ${ref.size}）`);
        }
      }
      return service.receiveConversation(exported, place);
    },
    resumeQueue: conversationId => service.resumeQueue(conversationId),
    renameModels: (agent, names) => {
      const renamed = service.renameModels(agent, names);
      events.emit('modelsRenamed', agent, names);
      return renamed;
    },
    setConversationData: (conversationId, value) => service.setExtensionData(conversationId, name, value),
    putItem: item => service.putExtensionItem(name, item),
    machines: {
      list: () => network().list(),
      find: idOrName => network().find(idOrName),
      named: idOrName => network().named(idOrName),
      ready: (id, waitMs) => network().ready(id, waitMs),
      call: (id, method, params, signal) => network().call(id, prefix + method, params, signal),
      note: (id, method, params) => network().note(id, prefix + method, params),
      handle: handlers => undoable(network().handle(name, handlers)),
      on: (event, listener) => undoable(network().on(event, machine => {
        try {
          listener(machine);
        } catch (error) {
          log('extension.listener.failed', { name, event, error: errorText(error) });
        }
      }))
    },
    media: {
      keepFile: async (conversationId, path) => visibleRef(await attachments.keepFile(conversationId, path)),
      keepBytes: async (conversationId, file, mimeType, bytes) => visibleRef(await attachments.keepBytes(conversationId, file, mimeType, bytes)),
      setItemMedia: (itemId, media) => service.setItemMedia(itemId, media),
      setAlertMedia: (turnId, media) => service.changeTurn(tx => transitions.setAlertMedia(tx, turnId, media))
    },
    on: (event, listener) => {
      const guarded = ((...args: HostEvents[typeof event]) => {
        try {
          (listener as (...values: unknown[]) => void)(...args);
        } catch (error) {
          log('extension.listener.failed', { name, event, error: errorText(error) });
        }
      }) as never;
      events.on(event, guarded);
      undoable(() => events.off(event, guarded));
    },
    method: (method, handler) => {
      const full = prefix + method;
      if (extensions.methods.has(full)) throw new Error(`方法 ${full} 已存在`);
      extensions.methods.set(full, handler);
      undoable(() => extensions.methods.delete(full));
    },
    tool: definition => {
      if (extensions.tools.has(definition.name)) throw new Error(`工具 ${definition.name} 已存在`);
      extensions.tools.set(definition.name, { ...definition, extension: name });
      undoable(() => extensions.tools.delete(definition.name));
    },
    tasks: {
      handle: (kind, handler) => {
        tasks.handle(prefix + kind, handler);
        undoable(() => tasks.unhandle(prefix + kind));
      },
      schedule: input => tasks.schedule({ ...input, kind: prefix + input.kind }),
      cancel: id => tasks.cancel(id)
    },
    hooks: {
      sessionOpen: (run, options) => register(extensions.sessionHooks as Hook<SessionOpenContext, unknown>[], { extension: name, run, ...(options?.last ? { last: true } : {}) }),
      turnStart: run => register(extensions.turnHooks as Hook<TurnStartContext, unknown>[], { extension: name, run }),
      endWork: run => register(extensions.endWorkHooks as Hook<EndWorkContext, unknown>[], { extension: name, run }),
      coordinates: run => register(extensions.coordinatorHooks as Hook<Conversation, unknown>[], { extension: name, run }),
      projectName: run => register(extensions.projectNameHooks as Hook<string, unknown>[], { extension: name, run })
    },
    state: {
      get: <T>(key: string, owner = '') => store.state<T>(name, owner, key),
      set: (key, value, owner = '') => store.write(tx => tx.setState(name, owner, key, value))
    },
    settings: () => extensions.settings(name),
    get localAddress() {
      return extensions.localAddress!;
    },
    routes: provide => {
      extensions.routeProviders.add(provide);
      undoable(() => extensions.routeProviders.delete(provide));
    },
    paths: {
      get data() {
        const folder = join(paths.dataDirectory, 'extension-data', name);
        mkdirSync(folder, { recursive: true });
        return folder;
      },
      hostData: paths.dataDirectory,
      chatRoot: paths.chatRoot, defaultDirectory: paths.defaultDirectory, home: homedir()
    },
    push: (target, event, data) => extensions.push(target, { type: 'extension', name, event, data }),
    notify: notice => {
      extensions.push({ all: true }, { type: 'extension', name, event: 'notification', data: notice });
      const about = notice.conversationId ? store.conversation(notice.conversationId) : null;
      if (about) events.emit('noticed', about, { title: notice.title, ...(notice.body ? { body: notice.body } : {}) });
    },
    ask: (conversationId, input, options) => service.ask(conversationId, 'questions' in input
      ? { request: 'question', questions: input.questions }
      : 'choices' in input
        ? {
            request: 'permission', action: 'tool', tool: input.title, title: input.title, input: {}, canAllowForSession: false, choices: input.choices,
            ...(input.body ? { description: input.body } : {}), ...(input.image ? { image: input.image } : {}),
            ...(input.note ? { note: input.note } : {}), ...(input.passwordRejected ? { passwordRejected: true } : {})
          }
        : { request: 'permission', action: 'tool', tool: input.title, description: input.confirm, input: {}, canAllowForSession: false }, options?.signal)
  };
}

function visibleRef({ id, name, mimeType, size }: AttachmentRef): AttachmentRef {
  return { id, name, mimeType, size };
}

function agentSender(store: Store, sender: string | { machine: string; conversationId: string }): Sender {
  if (typeof sender !== 'string') return { kind: 'agent', conversationId: sender.conversationId, machine: sender.machine };
  if (!store.conversation(sender)) throw new HostError('not_found', '发送方对话不存在');
  return { kind: 'agent', conversationId: sender };
}

function roleOf({ create, fork }: SendInput): { role?: string } {
  const role = create?.role ?? fork?.role;
  return role ? { role } : {};
}
