import type { BackgroundLimits } from './agents/background-commands.ts';
import { ConversationCommands } from './agents/remote/commands.ts';
import { agentTold, CommandResults } from './core/command-results.ts';
import { RemoteRunner } from './server/remote-runner.ts';
import { EventEmitter } from 'node:events';
import { mkdirSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentDriver } from './contracts/agents.ts';
import type { Extension, HostInfo, Log } from './contracts/extensions.ts';
import { AgentOptions } from './core/agent-options.ts';
import { ModelChoices } from './core/model-choice.ts';
import { ExtensionHost } from './core/extensions.ts';
import { discover, scan, type FoundExtension } from './core/loader.ts';
import { runOnThisKernel } from './core/extension-modules.ts';
import { ConversationService, type HostEventEmitter } from './core/service.ts';
import { TaskRunner } from './core/tasks.ts';
import type { Config } from './config.ts';
import { HOST_ID_FILE, HostServer, MCP_PATH } from './server/http.ts';
import { McpEndpoint } from './server/mcp.ts';
import { Methods } from './server/methods.ts';
import { Store } from './store/store.ts';
import { AttachmentStore } from './workspace/attachments.ts';
import { Devices, LOOPBACK, routes } from './server/devices.ts';
import { DeviceSessions } from './server/device-sessions.ts';
import { Invites } from './server/invites.ts';
import type { CarryingApp } from './core/mac-app.ts';
import { Updates, type LauncherLink } from './server/updates.ts';
import { Machines } from './server/machines/network.ts';
import { Installs } from './server/machines/install.ts';
import { identity } from './identity.ts';
import type { MachineNetwork } from './contracts/machines.ts';
import { hostVersion, runtimeVersion } from './server/version.ts';
import { prepareSections } from './server/sections.ts';
import { errorText, HostError } from './contracts/errors.ts';
import { withTimeout } from './agents/process.ts';
import type { AgentProcesses } from './agents/processes.ts';

export const PROTOCOL_VERSION = 1;
const RECEIPT_LIFETIME_MS = 24 * 60 * 60_000;
const FINISHED_TASK_LIFETIME_MS = 7 * 24 * 60 * 60_000;
const UPLOAD_GRACE_MS = 60 * 60_000;
const DRAFT_HOLD_MS = 30 * 24 * 60 * 60_000;
const LOCAL_SETTLE_MS = 300;
/// How long each step of closing may take. The launcher kills a Host that has not exited after a
/// minute, so one that hangs must not keep the rest from being done.
const CLOSE_STEP_MS = 5_000;

export interface Host {
  info: HostInfo;
  port: number;
  store: Store;
  service: ConversationService;
  tasks: TaskRunner;
  extensions: ExtensionHost;
  machines: Machines;
  close(): Promise<void>;
}

/// Agents shared between the owner's machines: this machine's own, which it lends to the others'
/// Hosts (`runs`), and those it borrows from them when it does not have them itself (`uses`), over
/// the machine connections (docs/connection.md).
export interface Lending {
  runs?: AgentDriver[];
  uses?: { readonly id: string; attach(machines: MachineNetwork, commands: ConversationCommands, onChanged?: () => void): void; lenderOf(state: unknown): string | null }[];
  commandLimits?: Partial<BackgroundLimits>;
  commandResults?: { recheckMs: number; afterRestartMs: number };
  goneMs?: number;
}

export async function startHost({ config, agents, extensions = [], log, version = hostVersion(), launcher = null, app = null, remote = null, processes = null }: {
  config: Config; agents: AgentDriver[]; extensions?: (Extension | FoundExtension)[]; log: Log; version?: string; launcher?: LauncherLink | null; app?: CarryingApp | null;
  remote?: Lending | null; processes?: AgentProcesses | null;
}): Promise<Host> {
  const drivers = new Map(agents.map(agent => [agent.id, agent]));
  const store = new Store(join(config.dataDirectory, 'host.sqlite'), agent => drivers.get(agent)?.askingMode ?? null);
  const info: HostInfo = { id: store.hostId(), name: store.hostName() ?? config.hostName, version, protocol: PROTOCOL_VERSION, platform: process.platform };
  // The Mac app reads it to tell its own Host from another one answering at 127.0.0.1 (http.ts,
  // #holdLoopback).
  writeFileSync(join(config.dataDirectory, HOST_ID_FILE), info.id);
  const agentOptions = new AgentOptions(store, drivers);
  agentOptions.apply();
  const modelChoices = new ModelChoices(store, drivers);
  const events: HostEventEmitter = new EventEmitter();
  const attachments = new AttachmentStore(join(config.dataDirectory, 'attachments'), store);
  const tasks: TaskRunner = new TaskRunner({ store, log, over: () => service.settleCut() });
  let extensionHost: ExtensionHost | null = null;
  const commands = new ConversationCommands(join(config.dataDirectory, 'command-output'), remote?.commandLimits, processes ? child => processes.trackGroup(child) : undefined);
  const service: ConversationService = new ConversationService({
    commands: { underWay: id => commandResults.underWay(id), stop: (id, since) => commandResults.stop(id, since) },
    store, agents: drivers, defaultPermission: agent => agentOptions.defaultPermission(agent), defaultModel: agent => modelChoices.defaultModel(agent), compactAt: agent => agentOptions.compactAt(agent), coordinatorCompactAt: agent => agentOptions.coordinatorCompactAt(agent), hostVersion: version, attachmentDirectory: attachments.directory, attachments, chatRoot: config.chatRoot, events, log,
    hooks: {
      sessionAdditions: context => extensionHost!.sessionAdditions(context),
      revision: () => extensionHost?.revision ?? 0,
      turnContext: context => extensionHost!.turnContext(context),
      endWork: async context => extensionHost?.endWork(context),
      coordinates: conversation => extensionHost?.coordinates(conversation) ?? false
    }
  });
  extensionHost = new ExtensionHost({
    store, attachments, service, tasks, events, agents: drivers, modelChoices, info, log, disabled: config.disabledExtensions,
    paths: { dataDirectory: config.dataDirectory, chatRoot: config.chatRoot, defaultDirectory: config.defaultDirectory }
  });
  const devices = new Devices(store, config.token);
  const ownRoutes = (): string[] => [...routes(config.routes, server.port, config.bindAddress), ...extensionHost.routes()];
  const machines = new Machines({
    store, hostId: info.id, name: info.name, source: Boolean(config.updateSource), routes: ownRoutes, log,
    revoked: id => {
      devices.revoke(id);
      server.disconnect(id);
      events.emit('deviceRevoked', id);
    },
    identified: () => server?.renewTls(),
    // Nobody's now: a device that has not heard would come back with its token and give its push key
    // again. Its connection ends after the answer to the one that took this Host out.
    removed: () => {
      for (const { id } of devices.list()) {
        devices.revoke(id);
        events.emit('deviceRevoked', id);
        setImmediate(() => server.disconnect(id));
      }
    }
  });
  const sessions = new DeviceSessions(machines.identity, devices);
  const invites = new Invites(machines);
  extensionHost.machines = machines;
  const installs = new Installs({
    routes: ownRoutes, source: config.updateSource,
    relay: () => String(extensionHost.settings('tunnel').relay ?? ''), macImage: identity.serverMacImage,
    settled: hostId => machines.list().some(machine => machine.id === hostId) ? 'added' : machines.state().revoked.includes(hostId) ? 'removed' : null
  });
  let closing = false;
  let agentsQueued = false;
  let deliverAgents = () => {};
  // Coalesce burst peer events (e.g. a lender coming online with several borrowed agents) into one
  // push so connected clients refresh `agents.list` right away instead of waiting up to 5 minutes.
  const agentsChanged = () => {
    if (closing || agentsQueued) return;
    agentsQueued = true;
    queueMicrotask(() => {
      agentsQueued = false;
      if (!closing) deliverAgents();
    });
  };
  for (const borrowed of remote?.uses ?? []) borrowed.attach(machines, commands, agentsChanged);
  const commandResults = new CommandResults({
    commands, store, service, tasks, log,
    away: id => {
      const agent = agentTold(store, id);
      const lender = agent && remote?.uses?.find(used => used.id === agent)?.lenderOf(store.latestThread(id, agent)?.state);
      return Boolean(lender && machines.find(lender)?.online === false);
    },
    resumes: () => extensionHost.settings('automation').resumeOnRestart !== false, ...remote?.commandResults
  });
  void commands.sweep();
  events.on('conversationDeleted', conversation => void commands.forget(conversation.id).catch(error => log('commands.forget.failed', { error: errorText(error) })));
  for (const driver of agents) driver.onLimits?.(limits => events.emit('limits', driver.id, limits));
  const runner = remote?.runs?.length
    ? new RemoteRunner({ drivers: remote.runs, dataDirectory: config.dataDirectory, localAddress: () => extensionHost.localAddress, machines, log, ...(remote.goneMs ? { goneMs: remote.goneMs } : {}) })
    : null;
  const upstream = {
    known: () => machines.list().some(machine => machine.source),
    fetch: async (path: string, signal?: AbortSignal): Promise<Response> => {
      const source = machines.list().find(machine => machine.online && machine.source);
      if (!source) throw new HostError('unsupported', '有 Host 源码的主机不在线');
      return machines.fetch(source.id, path, signal);
    }
  };
  const announce = () => server.deliver({ all: true }, { type: 'host', host: info, methods: methods.names() });
  const updates = new Updates({
    launcher, app, source: config.updateSource, log, running: () => store.runningTurns().length,
    ...(config.updateSource ? {} : { upstream }),
    swap: source => {
      runOnThisKernel(source);
      return extensionHost.sync('built-in', scan(join(source, 'extensions'), 'built-in'));
    },
    adopted: directory => {
      info.version = runtimeVersion(directory);
      announce();
    }
  });
  const methods = new Methods({
    info, store, service, agents: drivers, agentOptions, modelChoices,
    // Every device reads the agents again: their models or borrowed options may have changed.
    agentsChanged,
    extensions: extensionHost, tasks, devices, machines, installs, chatRoot: config.chatRoot,
    updates,
    invites,
    rename: name => {
      store.setHostName(name);
      info.name = name;
      machines.rename(name);
      log('host.renamed', { name });
      announce();
      return info;
    }
  });
  const server: HostServer = new HostServer({
    bindAddress: config.bindAddress,
    port: config.port,
    devices,
    sessions,
    invites,
    host: info,
    attachments,
    log,
    mcp: new McpEndpoint({ extensions: extensionHost, info, log }),
    bundleSource: config.updateSource,
    ...(runner ? { remote: runner } : {}),
    machines,
    installs,
    methods
  });
  deliverAgents = () => server.deliver({ all: true }, { type: 'extension', name: 'agents', event: 'changed', data: null });
  try {
    await server.listen();
  } catch (error) {
    store.close();
    throw error;
  }
  await processes?.endLeftovers();
  const local = LOOPBACK.has(config.bindAddress) || ['0.0.0.0', '::'].includes(config.bindAddress) ? '127.0.0.1' : config.bindAddress;
  const answering = `${local.includes(':') ? `[${local}]` : local}:${server.port}`;
  extensionHost.mcpBaseUrl = `http://${answering}${MCP_PATH}`;
  extensionHost.localAddress = answering;
  store.onChange(changes => {
    server.publish(changes);
    if (changes.conversations.length) events.emit('conversationsChanged', changes.conversations);
  });
  events.on('delta', delta => server.delta(delta));
  events.on('machineRequests', requests => server.deliver({ all: true }, { type: 'requests', requests }));
  extensionHost.push = (target, message) => server.deliver(target, message);
  const localExtensions = join(config.dataDirectory, 'extensions');
  await extensionHost.add([
    ...extensions.map(entry => ('extension' in entry ? entry : { extension: entry, source: { kind: 'built-in' as const, path: null } })),
    ...await discover(localExtensions, 'local')
  ]);
  extensionHost.changed = announce;
  const watcher = watchLocalExtensions(localExtensions, extensionHost, log);
  const step = (name: string, work: Promise<unknown> | undefined) => withTimeout(Promise.resolve(work), CLOSE_STEP_MS)
    .catch(error => log('host.close.step.failed', { step: name, error: errorText(error) }));
  if (launcher) {
    await launcher.prepared();
    log('host.committed', { version: launcher.version });
    if (await app?.replaced()) {
      log('host.app.restarting', { reason: 'the app was replaced before this Host started' });
      try {
        watcher.close();
        await step('connections', server.close());
        await step('extensions', extensionHost.stop());
        store.close();
      } finally {
        app!.restart();
      }
      return new Promise(() => undefined);
    }
  }
  server.open();
  commandResults.interrupted();
  service.started();
  tasks.start();
  machines.start();
  updates.followApp();
  const pruning = setInterval(() => {
    void commands.sweep();
    store.pruneReceipts(new Date(Date.now() - RECEIPT_LIFETIME_MS));
    store.pruneTasks(new Date(Date.now() - FINISHED_TASK_LIFETIME_MS));
    void attachments.sweep(new Date(Date.now() - UPLOAD_GRACE_MS), new Date(Date.now() - DRAFT_HOLD_MS))
      .catch(error => log('attachments.sweep.failed', { error: errorText(error) }));
  }, 60 * 60_000);
  pruning.unref();
  setTimeout(() => void prepareSections(store, () => closing).catch(error => log('sections.prepare.failed', { error: errorText(error) })), 3_000).unref();
  return {
    info,
    port: server.port,
    store,
    service,
    tasks,
    extensions: extensionHost,
    machines,
    async close() {
      closing = true;
      watcher.close();
      updates.stop();
      clearInterval(pruning);
      server.refuse();
      machines.leave();
      await Promise.all([step('tasks', tasks.stop()), step('agents', service.shutdown()), step('remote', runner?.stop())]);
      commands.close();
      await step('drivers', Promise.all(agents.map(agent => agent.stop?.().catch(() => undefined))));
      await step('processes', processes?.stop());
      await step('connections', server.close());
      await step('extensions', extensionHost.stop());
      store.close();
    }
  };
}

function watchLocalExtensions(folder: string, extensions: ExtensionHost, log: Log): { close(): void } {
  mkdirSync(folder, { recursive: true });
  let waiting: NodeJS.Timeout | null = null;
  const sync = () => {
    waiting = null;
    void extensions.sync('local', scan(folder, 'local')).then(({ replaced, removed, failed }) => {
      if (replaced.length || removed.length) log('extensions.local.synced', { replaced, removed, failed });
    }, error => log('extensions.local.failed', { error: errorText(error) }));
  };
  try {
    const watcher = watch(folder, { recursive: true }, () => {
      if (waiting) clearTimeout(waiting);
      waiting = setTimeout(sync, LOCAL_SETTLE_MS);
    });
    watcher.on('error', error => log('extensions.local.watch.failed', { error: errorText(error) }));
    return { close: () => { if (waiting) clearTimeout(waiting); watcher.close(); } };
  } catch (error) {
    log('extensions.local.watch.failed', { error: errorText(error) });
    return { close: () => undefined };
  }
}
