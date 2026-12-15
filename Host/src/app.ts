import { RemoteRunner } from './server/remote-runner.ts';
import { EventEmitter } from 'node:events';
import { mkdirSync, watch } from 'node:fs';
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
import { HostServer, MCP_PATH } from './server/http.ts';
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
import type { MachineNetwork } from './contracts/machines.ts';
import { hostVersion, runtimeVersion } from './server/version.ts';
import { prepareSections } from './server/sections.ts';
import { errorText, HostError } from './contracts/errors.ts';
import { withTimeout } from './agents/process.ts';
import type { AgentProcesses } from './agents/processes.ts';

export const PROTOCOL_VERSION = 1;
const RECEIPT_LIFETIME_MS = 24 * 60 * 60_000;
const FINISHED_TASK_LIFETIME_MS = 7 * 24 * 60 * 60_000;
/// An upload has this long to be sent before it counts as unused; one an app says is in a draft,
/// this long after it last said so (`attachments.hold`).
const UPLOAD_GRACE_MS = 60 * 60_000;
const DRAFT_HOLD_MS = 30 * 24 * 60 * 60_000;
/// A local extension's files are read once they have been still this long.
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

/// Claude Code shared between machines: this machine's own, which it runs for other machines'
/// Hosts (`runs`), and the one this machine uses (`uses`), which may be another machine's, over the
/// machine connections; `usesLocal` says whether it is this machine's own now.
export interface SharedClaude {
  runs?: AgentDriver;
  uses?: { attach(machines: MachineNetwork): void; readonly usesLocal?: boolean };
}

/// Assembles the kernel and starts it. The port is bound before anything else runs, so a second
/// Host on the same port exits without touching shared state. Extensions load before recovery,
/// so they see the turns a restart ended.
/// `extensions` are the built-in ones (found by `discover` for the real Host, chosen by tests);
/// extensions in the data directory load after them, and again whenever its files change. Tests give `version`,
/// the package's alone, so what they record does not change with each commit.
/// Under the launcher (`launcher`), the Host then says it is prepared and waits for the commit
/// before it serves clients, takes sessions back or runs tasks: a trial the launcher rolls back
/// has changed nothing but what a new schema migrated.
/// When the Mac app it came with (`app`) was replaced, it then has OrZen Host.app start again
/// instead, before anything else goes on: so an update restarts the conversations' turns once.
/// `processes` are those the agents run in: what the last Host left running ends before this one
/// takes its conversations back, and none outlives this one's closing.
export async function startHost({ config, agents, extensions = [], log, version = hostVersion(), launcher = null, app = null, remote = null, processes = null }: {
  config: Config; agents: AgentDriver[]; extensions?: (Extension | FoundExtension)[]; log: Log; version?: string; launcher?: LauncherLink | null; app?: CarryingApp | null;
  remote?: SharedClaude | null; processes?: AgentProcesses | null;
}): Promise<Host> {
  const drivers = new Map(agents.map(agent => [agent.id, agent]));
  const store = new Store(join(config.dataDirectory, 'host.sqlite'), agent => drivers.get(agent)?.askingMode ?? null);
  // The name the owner gave it outranks the one it was installed with (`ORZEN_HOST_NAME`) or the system's.
  const info: HostInfo = { id: store.hostId(), name: store.hostName() ?? config.hostName, version, protocol: PROTOCOL_VERSION, platform: process.platform };
  const agentOptions = new AgentOptions(store, drivers);
  agentOptions.apply();
  const modelChoices = new ModelChoices(store, drivers);
  const events: HostEventEmitter = new EventEmitter();
  const attachments = new AttachmentStore(join(config.dataDirectory, 'attachments'), store);
  const tasks: TaskRunner = new TaskRunner({ store, log, over: () => service.settleCut() });
  let extensionHost: ExtensionHost | null = null;
  const service: ConversationService = new ConversationService({
    store, agents: drivers, defaultPermission: agent => agentOptions.defaultPermission(agent), defaultModel: agent => modelChoices.defaultModel(agent), compactAt: agent => agentOptions.compactAt(agent), coordinatorCompactAt: agent => agentOptions.coordinatorCompactAt(agent), hostVersion: version, attachmentDirectory: attachments.directory, attachments, chatRoot: config.chatRoot, events, log,
    hooks: {
      sessionAdditions: context => extensionHost!.sessionAdditions(context),
      revision: () => extensionHost?.revision ?? 0,
      turnContext: context => extensionHost!.turnContext(context),
      coordinates: conversation => extensionHost?.coordinates(conversation) ?? false
    }
  });
  extensionHost = new ExtensionHost({
    store, attachments, service, tasks, events, agents: drivers, modelChoices, info, log, disabled: config.disabledExtensions,
    paths: { dataDirectory: config.dataDirectory, chatRoot: config.chatRoot, defaultDirectory: config.defaultDirectory }
  });
  // A device's paired record gone for its certificate's: its push key went with it, and it follows
  // again under its own.
  const devices = new Devices(store, config.token, id => events.emit('deviceRevoked', id));
  // Where devices and other machines reach this Host: its own addresses, then its tunnel's.
  const ownRoutes = (): string[] => [...routes(config.routes, server.port, config.bindAddress), ...extensionHost.routes()];
  const machines = new Machines({
    store, hostId: info.id, name: info.name, source: Boolean(config.updateSource), routes: ownRoutes, log,
    // A device taken out: its token stops answering, its connections close, extensions are told.
    revoked: id => {
      devices.revoke(id);
      server.disconnect(id);
      events.emit('deviceRevoked', id);
    }
  });
  const sessions = new DeviceSessions(machines.identity, devices);
  const invites = new Invites(machines);
  extensionHost.machines = machines;
  const installs = new Installs({
    routes: ownRoutes, name: () => info.name, source: config.updateSource,
    // A new server runs its Claude Code here when this Host has it, as the others do.
    claudeHere: () => drivers.has('claude-code') && (!remote?.uses || remote.uses.usesLocal === true),
    relay: () => String(extensionHost.settings('tunnel').relay ?? '')
  });
  remote?.uses?.attach(machines);
  for (const driver of agents) driver.onLimits?.(limits => events.emit('limits', driver.id, limits));
  const runner = remote?.runs
    ? new RemoteRunner({ driver: remote.runs, dataDirectory: config.dataDirectory, localAddress: () => extensionHost.localAddress, machines, log })
    : null;
  // A machine without the source fetches new versions from one that has it.
  const upstream = {
    known: () => machines.list().some(machine => machine.source),
    fetch: async (path: string, signal?: AbortSignal): Promise<Response> => {
      const source = machines.list().find(machine => machine.online && machine.source);
      if (!source) throw new HostError('unsupported', '有 Host 源码的主机不在线');
      return machines.fetch(source.id, path, signal);
    }
  };
  // Apps learn the Host's version and methods from `hello`; when extensions come and go, or the
  // Host takes on a version without a restart, they are told again.
  const announce = () => server.deliver({ all: true }, { type: 'host', host: info, methods: methods.names() });
  const updates = new Updates({
    launcher, app, source: config.updateSource, log, running: () => store.runningTurns().length,
    ...(config.updateSource ? {} : { upstream }),
    // A version that changes only extensions: its extensions run on this kernel.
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
    // Every device reads the agents again: their models are listed otherwise now.
    agentsChanged: () => server.deliver({ all: true }, { type: 'extension', name: 'agents', event: 'changed', data: null }),
    extensions: extensionHost, tasks, devices, machines, installs, chatRoot: config.chatRoot,
    updates,
    invites,
    // Renamed by the owner: kept with its data, and every app and machine connected told now.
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
  try {
    await server.listen();
  } catch (error) {
    store.close();
    throw error;
  }
  await processes?.endLeftovers();
  // Agents run on this machine and reach the MCP server over loopback when the Host listens there.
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
  service.started();
  tasks.start();
  machines.start();
  updates.followApp();
  const pruning = setInterval(() => {
    store.pruneReceipts(new Date(Date.now() - RECEIPT_LIFETIME_MS));
    store.pruneTasks(new Date(Date.now() - FINISHED_TASK_LIFETIME_MS));
    void attachments.sweep(new Date(Date.now() - UPLOAD_GRACE_MS), new Date(Date.now() - DRAFT_HOLD_MS))
      .catch(error => log('attachments.sweep.failed', { error: errorText(error) }));
  }, 60 * 60_000);
  pruning.unref();
  let closing = false;
  // After an update that cuts conversations anew, once the agents and apps are back.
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
      // The agents first, with what starts them: the machines they reach or run for are still connected.
      await Promise.all([step('tasks', tasks.stop()), step('agents', service.shutdown()), step('remote', runner?.stop())]);
      await step('drivers', Promise.all(agents.map(agent => agent.stop?.().catch(() => undefined))));
      await step('processes', processes?.stop());
      await step('connections', server.close());
      await step('extensions', extensionHost.stop());
      store.close();
    }
  };
}

/// Adds, loads again and removes the extensions of the data directory's `extensions` folder as its
/// files change, once they have been still for a moment.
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
