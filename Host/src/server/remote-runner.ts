import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { borrowSpace, LENT_HELD, LENT_METHODS, REMOTE_WORKSPACES, toWire, type LentArgs, type LentMethod, type LentResult, type LentStatus } from '../contracts/remote-channel.ts';
import type { MachineInfo, MachineNetwork } from '../contracts/machines.ts';
import type { AgentDriver, AgentEvent, AgentSession, McpServer, OpenSessionOptions } from '../contracts/agents.ts';
import type { Log } from '../contracts/extensions.ts';
import type { RequestAnswer } from '../contracts/records.ts';
import { BorrowFolders } from './borrow-folders.ts';
import { forgetMemory, memoryFiles } from './remote-memory.ts';
import { REMOTE_MCP_PATH } from './http.ts';
import { serveRpc } from './mcp.ts';

const GONE_MS = 30 * 60_000;

interface RunnerOptions {
  /// This machine's own agents: those that can (`AgentDriver.lends`) run sessions for another machine.
  drivers: AgentDriver[];
  dataDirectory: string;
  localAddress: () => string | null;
  machines: MachineNetwork;
  log: Log;
  /// How long sessions are kept for a machine that went away: half an hour but in tests.
  goneMs?: number;
}

interface Running {
  ref: string;
  agent: string;
  session: AgentSession;
  secret: string;
  respond: Map<string, (answer: RequestAnswer) => void>;
  pictures: string;
}

interface Peer {
  id: string;
  name: string;
  sessions: Map<string, Running>;
  expiry: NodeJS.Timeout | null;
}

export class RemoteRunner {
  #options: RunnerOptions;
  #drivers: Map<string, AgentDriver>;
  #peers = new Map<string, Peer>();
  #bridges = new Map<string, { peer: Peer; ref: string; agent: string }>();
  #leaving = new Map<string, Promise<void>>();
  #stopping = false;
  #folders: BorrowFolders;

  constructor(options: RunnerOptions) {
    this.#options = options;
    this.#folders = new BorrowFolders(options.dataDirectory);
    this.#drivers = new Map(options.drivers.map(driver => [driver.id, driver]));
    const { machines } = options;
    machines.handle('lend', {
      call: (from, method, params) => this.#stopping ? this.#leaving.get(from.id) ?? null : this.#call(this.#peer(from), method, params ?? {}),
      note: (from, method, params) => this.#note(this.#peer(from), method, params),
      whileLeaving: ['close']
    });
    machines.on('offline', machine => {
      const peer = this.#peers.get(machine.id);
      if (!peer?.sessions.size || peer.expiry) return;
      peer.expiry = setTimeout(() => void this.#forget(peer, true), this.#options.goneMs ?? GONE_MS);
      peer.expiry.unref();
    });
    machines.on('online', machine => {
      const peer = this.#peers.get(machine.id);
      if (peer?.expiry) clearTimeout(peer.expiry);
      if (peer) peer.expiry = null;
    });
    for (const driver of this.#drivers.values()) driver.onLimits?.(limits => {
      if (driver.lends) for (const peer of this.#peers.values()) if (machines.find(peer.id)?.online) machines.note(peer.id, `${borrowSpace(driver.id)}.limits`, limits);
    });
    machines.on('restarted', machine => {
      const peer = this.#peers.get(machine.id);
      if (peer) void this.#forget(peer);
    });
  }

  async mcp(request: IncomingMessage, response: ServerResponse, secret: string, server: string): Promise<void> {
    const bridge = this.#bridges.get(secret);
    if (!bridge) {
      response.writeHead(404).end();
      return;
    }
    let next = 0;
    await serveRpc(request, response, async (message, signal) => {
      const id = `${secret.slice(0, 8)}-${Date.now()}-${next++}`;
      const space = borrowSpace(bridge.agent);
      signal.addEventListener('abort', () => this.#options.machines.note(bridge.peer.id, `${space}.mcpCancel`, { request: id }), { once: true });
      return this.#options.machines.call(bridge.peer.id, `${space}.mcp`, { ref: bridge.ref, server, request: id, message });
    });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await Promise.all([...this.#peers.values()].map(peer => this.#forget(peer)));
  }

  #peer(machine: MachineInfo): Peer {
    const known = this.#peers.get(machine.id);
    if (known) return known;
    const peer: Peer = { id: machine.id, name: machine.name, sessions: new Map(), expiry: null };
    this.#peers.set(machine.id, peer);
    this.#options.log('remote.peer', { name: machine.name });
    return peer;
  }

  /// `away`: that machine was gone too long, and hears when it is back that what ran here ended.
  async #forget(peer: Peer, away = false): Promise<void> {
    if (peer.expiry) clearTimeout(peer.expiry);
    if (this.#peers.get(peer.id) === peer) this.#peers.delete(peer.id);
    const closed = Promise.all([this.#leaving.get(peer.id), ...[...peer.sessions.values()].map(running => this.#close(peer, running, away))]).then(() => undefined);
    this.#leaving.set(peer.id, closed);
    await closed;
    if (this.#leaving.get(peer.id) === closed) this.#leaving.delete(peer.id);
  }

  /// Closes a session, as that machine asked or after it was gone too long; that machine hears it
  /// ended, as not every agent says so when it is closed. Ended while that machine was away, its
  /// turn and what it asked are over there too (`restarted`), and it hears so before anything the
  /// agent says as it closes.
  async #close(peer: Peer, running: Running, away = false): Promise<void> {
    if (!this.#ended(peer, running.ref)) return;
    const ended = (event: AgentEvent) => this.#options.machines.note(peer.id, `${borrowSpace(running.agent)}.event`, { ref: running.ref, event });
    if (away) ended({ type: 'ended', error: `断开太久，${this.#options.machines.name} 上的会话已结束`, restarted: true });
    await running.session.close().catch(error => this.#options.log('remote.close.failed', { error: String(error) }));
    if (!away && !this.#stopping) ended({ type: 'ended', error: null });
  }

  /// A session that ended: nothing of it is kept for that machine any more. False when it had.
  #ended(peer: Peer, ref: string): boolean {
    const running = peer.sessions.get(ref);
    if (!running) return false;
    peer.sessions.delete(ref);
    this.#bridges.delete(running.secret);
    rmSync(running.pictures, { recursive: true, force: true });
    return true;
  }

  /// Claude Code's memory here for that machine's folder, which sessions kept until it moved to that
  /// machine; null when there was never a session, or the memory is one folder for every project here.
  async #memory(peer: Peer, driver: AgentDriver, cwd: string): Promise<string | null> {
    const folder = this.#folders.remembered(peer, cwd);
    if (!folder) return null;
    const memory = await driver.memoryFolder?.(folder) ?? null;
    return memory?.includes(REMOTE_WORKSPACES) ? memory : null;
  }

  #running(peer: Peer, ref: string): Running {
    const running = peer.sessions.get(ref);
    if (!running) throw new Error('这个会话已经结束');
    return running;
  }

  /// One looked for late knows whether it lends only once found, which asking its status does.
  async #lending(agent: unknown): Promise<AgentDriver | null> {
    const driver = typeof agent === 'string' ? this.#drivers.get(agent) : undefined;
    if (driver && !driver.lends) await driver.status();
    return driver?.lends ? driver : null;
  }

  async #driver(agent: unknown): Promise<AgentDriver> {
    const driver = await this.#lending(agent);
    if (!driver) throw new Error(`这台主机不出借 ${String(agent)}`);
    return driver;
  }

  async #call(peer: Peer, method: string, params: any): Promise<unknown> {
    if (method === 'status') return this.#status(params.agent);
    const driver = await this.#driver(params.agent);
    if ((LENT_METHODS as string[]).includes(method)) return this.#lent(peer, driver, method as LentMethod, params.args ?? []);
    switch (method) {
      case 'open': return this.#open(peer, driver, params);
      case 'send': return this.#running(peer, params.ref).session.send(this.#input(this.#running(peer, params.ref), params.input));
      case 'steer': return this.#running(peer, params.ref).session.steer(this.#input(this.#running(peer, params.ref), params.input));
      case 'interrupt': return this.#running(peer, params.ref).session.interrupt();
      case 'update': return this.#running(peer, params.ref).session.update(params.settings);
      case 'close': {
        const running = peer.sessions.get(params.ref);
        return running ? this.#close(peer, running) : null;
      }
      case 'memoryLeft': {
        const folder = await this.#memory(peer, driver, params.cwd);
        return folder ? memoryFiles(folder) : [];
      }
      case 'memoryTaken': {
        const folder = await this.#memory(peer, driver, params.cwd);
        return folder ? forgetMemory(folder, params.names) : null;
      }
      default: throw new Error(`不支持 ${method}`);
    }
  }

  async #status(agent: unknown): Promise<LentStatus> {
    const driver = await this.#lending(agent);
    if (!driver) {
      return {
        id: String(agent), name: String(agent), available: false, reason: '这台主机不出借它', version: null, models: [], permissionModes: [],
        capabilities: {}, commands: [], lendable: false, methods: [], held: {}
      };
    }
    const status = await driver.status();
    const signedIn = status.available ? await driver.signedIn?.().catch(() => null) ?? null : null;
    return {
      ...status, lendable: status.available && signedIn !== false,
      permissionModes: status.permissionModes.map(({ lent, ...mode }) => lent ? { ...mode, description: lent } : mode),
      methods: LENT_METHODS.filter(method => typeof driver[method] === 'function'),
      held: Object.fromEntries(LENT_HELD.map(key => {
        const value: unknown = driver[key];
        return [key, typeof value === 'function' ? value.call(driver) : value];
      }).filter(([, value]) => value !== undefined))
    };
  }

  /// One of the agent's own methods, asked for another machine: its folders there are their folders here.
  async #lent<M extends LentMethod>(peer: Peer, driver: AgentDriver, method: M, args: LentArgs<M>): Promise<unknown> {
    const own = driver[method];
    if (typeof own !== 'function') throw new Error(`${driver.name} 没有 ${method}`);
    const folders = this.#folders;
    const here: Here = {
      folder: cwd => folders.folder(peer, cwd),
      of: (cwd, nativeId) => folders.resumed(peer, cwd, driver, nativeId),
      origin: folder => folders.origin(peer, folder),
      workspaces: cwd => folders.workspaces(peer, cwd),
      find: nativeId => folders.find(peer, driver, nativeId),
      named: nativeId => folders.named(driver, nativeId)
    };
    const answer = HERE[method] as unknown as (call: (...args: unknown[]) => Promise<unknown>, args: unknown[], here: Here) => Promise<unknown>;
    return toWire(await answer((...given) => (own as (...args: unknown[]) => Promise<unknown>).apply(driver, given), args, here));
  }

  #note(peer: Peer, method: string, params: any): void {
    if (method === 'respond') {
      const running = peer.sessions.get(params.ref);
      const respond = running?.respond.get(params.nativeId);
      running?.respond.delete(params.nativeId);
      respond?.(params.answer);
    } else if (method === 'closeLater') {
      const running = peer.sessions.get(params.ref);
      if (running) void this.#close(peer, running);
    }
  }

  async #open(peer: Peer, driver: AgentDriver, params: any): Promise<{ nativeId: string; model: string | null }> {
    const secret = randomBytes(24).toString('hex');
    await this.#leaving.get(peer.id);
    const address = this.#options.localAddress();
    if (!address) throw new Error('这台主机的 Host 还没有准备好');
    this.#bridges.set(secret, { peer, ref: params.ref, agent: driver.id });
    const respond = new Map<string, (answer: RequestAnswer) => void>();
    const servers: McpServer[] = (params.servers as { name: string; trusted: boolean; timeoutSeconds?: number }[]).map(server => ({
      type: 'http', name: server.name, url: `http://${address}${REMOTE_MCP_PATH}/${secret}/${encodeURIComponent(server.name)}`,
      trusted: server.trusted, ...(server.timeoutSeconds ? { timeoutSeconds: server.timeoutSeconds } : {})
    }));
    const options: OpenSessionOptions = {
      conversationId: params.conversationId, nativeId: params.nativeId, state: params.state, cwd: params.nativeId ? await this.#folders.resumed(peer, params.cwd, driver, params.nativeId) : this.#folders.folder(peer, params.cwd),
      model: params.model, effort: params.effort, fast: params.fast, permissionMode: params.permissionMode,
      ...(typeof params.compactAt === 'number' ? { compactAt: params.compactAt } : {}),
      instructions: params.instructions, mcpServers: servers, attachmentDirectory: this.#options.dataDirectory,
      remote: { cwd: params.cwd }, ...(params.history ? { history: params.history } : {})
    };
    const space = borrowSpace(driver.id);
    const listener = (event: AgentEvent) => {
      if (this.#stopping) return;
      if (event.type === 'request') {
        const { respond: answer, ...rest } = event;
        respond.set(event.nativeId, answer);
        this.#options.machines.note(peer.id, `${space}.event`, { ref: params.ref, event: rest });
        return;
      }
      this.#options.machines.note(peer.id, `${space}.event`, { ref: params.ref, event });
      if (event.type === 'ended') this.#ended(peer, params.ref);
    };
    let session: AgentSession;
    try {
      session = await driver.open(options, listener);
    } catch (error) {
      this.#bridges.delete(secret);
      throw error;
    }
    if (this.#peers.get(peer.id) !== peer) {
      this.#bridges.delete(secret);
      await session.close().catch(error => this.#options.log('remote.close.failed', { error: String(error) }));
      throw new Error('那台主机的 Host 重启了');
    }
    const pictures = mkdtempSync(join(this.#folders.ownRoot(peer), 'pictures-'));
    peer.sessions.set(params.ref, { ref: params.ref, agent: driver.id, session, secret, respond, pictures });
    if (!this.#options.machines.find(peer.id)?.online && !peer.expiry) {
      peer.expiry = setTimeout(() => void this.#forget(peer, true), this.#options.goneMs ?? GONE_MS);
      peer.expiry.unref();
    }
    return { nativeId: session.nativeId, model: session.model ?? null };
  }

  #input(running: Running, input: any): any {
    return {
      ...input,
      attachments: input.attachments.map(({ data, ...attachment }: { data?: string; id: string; path: string }) => {
        if (!data) return attachment;
        const path = join(running.pictures, `${attachment.id}`);
        writeFileSync(path, Buffer.from(data, 'base64'));
        return { ...attachment, path };
      })
    };
  }

}

interface Here {
  /// The folder for that machine's folder, for a new session.
  folder(cwd: string): string;
  /// The folder a session of that machine's folder is in.
  of(cwd: string, nativeId: string): Promise<string>;
  origin(folder: string): string;
  /// The folders of that machine's sessions here, those for its folder with `cwd`.
  workspaces(cwd?: string): string[];
  /// The folder a session of that machine's is in, null when none (`BorrowFolders.find`).
  find(nativeId: string): Promise<string | null>;
  /// The folder kept by a machine's name a session is in, only to go on with; null when none.
  named(nativeId: string): Promise<string | null>;
}

/// How each lent method is asked here for another machine: its folders made the folders here
/// that stand for them, and back.
const HERE: { [M in LentMethod]: (call: (...args: LentArgs<M>) => Promise<LentResult<M>>, args: LentArgs<M>, here: Here) => Promise<LentResult<M>> } = {
  limits: (call, args) => call(...args),
  resetLimits: (call, args) => call(...args),
  queryResets: (call, args) => call(...args),
  generate: (call, [input]) => call({ ...input, lent: true }),
  // A session of this machine's own, or another's, may have the same id, copied over with its
  // records: only the one in that machine's folders is its own to find, delete or move. One in a
  // folder kept by a machine's name is found, to go on with, and kept.
  sessionMetadata: async (call, [nativeId], here) => {
    const folder = await here.find(nativeId) ?? await here.named(nativeId);
    return folder ? call(nativeId, { cwd: folder }) : null;
  },
  commands: (call, [cwd], here) => call(here.folder(cwd), { lent: true }),
  contextLimit: (call, [model, cwd], here) => call(model, here.folder(cwd)),
  compactionSummary: async (call, [nativeId, cwd, options], here) => call(nativeId, await here.of(cwd, nativeId), { ...options, lent: true }),
  branch: async (call, [input], here) => call({ ...input, cwd: await here.of(input.cwd, input.nativeId) }),
  endWork: async (call, [nativeId, turns], here) => {
    if (await here.find(nativeId) ?? await here.named(nativeId)) await call(nativeId, turns);
  },
  deleteSession: async (call, [nativeId], here) => {
    const folder = await here.find(nativeId);
    if (folder) return call(nativeId, folder);
    if (await here.named(nativeId)) return 'kept';
  },
  moveSession: async (call, [nativeId, _from, to], here) => {
    const folder = await here.find(nativeId);
    if (!folder) throw new Error(await here.named(nativeId) ? '这个会话在按主机名字分的旧目录里，只能续接，不移动' : '这台主机上没有这个会话');
    return call(nativeId, folder, here.folder(to));
  },
  readSession: async (call, [nativeId, options], here) => {
    const folder = options?.cwd ? await here.of(options.cwd, nativeId) : await here.find(nativeId) ?? await here.named(nativeId);
    if (!folder) throw new Error('这台主机上没有这个会话');
    const history = await call(nativeId, { ...options, cwd: folder });
    return { ...history, cwd: here.origin(history.cwd) };
  },
  listSessions: async (call, [options], here) => {
    const folders = here.workspaces(options.cwd ?? undefined);
    const lists = await Promise.all(folders.map(cwd => call({ ...options, cwd })));
    return lists.flat().map(entry => ({ ...entry, cwd: here.origin(entry.cwd) }));
  }
};

