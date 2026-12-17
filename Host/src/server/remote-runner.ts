import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, sep } from 'node:path';
import { REMOTE_WORKSPACES } from '../contracts/remote-channel.ts';
import type { MachineInfo, MachineNetwork } from '../contracts/machines.ts';
import type { AgentDriver, AgentEvent, AgentSession, McpServer, OpenSessionOptions } from '../contracts/agents.ts';
import type { Log } from '../contracts/extensions.ts';
import type { RequestAnswer } from '../contracts/records.ts';
import { forgetMemory, memoryFiles } from './remote-memory.ts';
import { REMOTE_MCP_PATH } from './http.ts';
import { serveRpc } from './mcp.ts';

const GONE_MS = 30 * 60_000;

interface RunnerOptions {
  driver: AgentDriver;
  dataDirectory: string;
  localAddress: () => string | null;
  machines: MachineNetwork;
  log: Log;
}

interface Running {
  ref: string;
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
  #peers = new Map<string, Peer>();
  #bridges = new Map<string, { peer: Peer; ref: string }>();
  #leaving = new Map<string, Promise<void>>();
  #stopping = false;

  constructor(options: RunnerOptions) {
    this.#options = options;
    const { machines } = options;
    machines.handle('claude', {
      call: (from, method, params) => this.#stopping ? this.#leaving.get(from.id) ?? null : this.#call(this.#peer(from), method, params),
      note: (from, method, params) => this.#note(this.#peer(from), method, params),
      whileLeaving: ['close']
    });
    machines.on('offline', machine => {
      const peer = this.#peers.get(machine.id);
      if (!peer?.sessions.size || peer.expiry) return;
      peer.expiry = setTimeout(() => void this.#forget(peer), GONE_MS);
      peer.expiry.unref();
    });
    machines.on('online', machine => {
      const peer = this.#peers.get(machine.id);
      if (peer?.expiry) clearTimeout(peer.expiry);
      if (peer) peer.expiry = null;
    });
    options.driver.onLimits?.(limits => {
      for (const peer of this.#peers.values()) if (machines.find(peer.id)?.online) machines.note(peer.id, 'claude-client.limits', limits);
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
      signal.addEventListener('abort', () => this.#options.machines.note(bridge.peer.id, 'claude-client.mcpCancel', { request: id }), { once: true });
      return this.#options.machines.call(bridge.peer.id, 'claude-client.mcp', { ref: bridge.ref, server, request: id, message });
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

  async #forget(peer: Peer): Promise<void> {
    if (peer.expiry) clearTimeout(peer.expiry);
    if (this.#peers.get(peer.id) === peer) this.#peers.delete(peer.id);
    const closed = Promise.all([this.#leaving.get(peer.id), ...[...peer.sessions.values()].map(running => this.#close(peer, running))]).then(() => undefined);
    this.#leaving.set(peer.id, closed);
    await closed;
    if (this.#leaving.get(peer.id) === closed) this.#leaving.delete(peer.id);
  }

  async #close(peer: Peer, running: Running): Promise<void> {
    peer.sessions.delete(running.ref);
    this.#bridges.delete(running.secret);
    await running.session.close().catch(error => this.#options.log('remote.close.failed', { error: String(error) }));
    rmSync(running.pictures, { recursive: true, force: true });
  }

  /// The folder a session of that machine's folder runs in here: Claude Code keeps its records by
  /// folder, so it must stay the same, and it keeps nothing else there.
  #folder(machine: string, cwd: string): string {
    const folder = this.#kept(machine, cwd);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '.orzen-origin'), cwd);
    return realpathSync(folder);
  }

  /// Claude Code's memory here for that machine's folder, which sessions kept until it moved to that
  /// machine; null when there was never a session, or the memory is one folder for every project here.
  async #memory(peer: Peer, driver: AgentDriver, cwd: string): Promise<string | null> {
    const folder = this.#kept(peer.name, cwd);
    if (!existsSync(folder)) return null;
    const memory = await driver.memoryFolder?.(realpathSync(folder)) ?? null;
    return memory?.includes(REMOTE_WORKSPACES) ? memory : null;
  }

  #kept(machine: string, cwd: string): string {
    return join(this.#root(machine), createHash('sha256').update(cwd).digest('hex').slice(0, 24));
  }

  #root(machine: string): string {
    return join(this.#options.dataDirectory, REMOTE_WORKSPACES, folderName(machine));
  }

  #running(peer: Peer, ref: string): Running {
    const running = peer.sessions.get(ref);
    if (!running) throw new Error('这个会话已经结束');
    return running;
  }

  async #call(peer: Peer, method: string, params: any): Promise<unknown> {
    const { driver } = this.#options;
    switch (method) {
      case 'status': return driver.status();
      case 'open': return this.#open(peer, driver, params);
      case 'send': return this.#running(peer, params.ref).session.send(this.#input(this.#running(peer, params.ref), params.input));
      case 'steer': return this.#running(peer, params.ref).session.steer(this.#input(this.#running(peer, params.ref), params.input));
      case 'interrupt': return this.#running(peer, params.ref).session.interrupt();
      case 'update': return this.#running(peer, params.ref).session.update(params.settings);
      case 'close': {
        const running = peer.sessions.get(params.ref);
        return running ? this.#close(peer, running) : null;
      }
      case 'branch': return driver.branch?.({ ...params, cwd: this.#folder(peer.name, params.cwd) });
      case 'listSessions': return this.#list(peer, driver, params.options);
      case 'readSession': {
        const history = await driver.readSession!(params.nativeId);
        return { ...history, cwd: this.#origin(peer, history.cwd) };
      }
      case 'sessionMetadata': return driver.sessionMetadata?.(params.nativeId) ?? null;
      case 'deleteSession': return driver.deleteSession?.(params.nativeId, this.#folder(peer.name, params.cwd));
      case 'moveSession': return driver.moveSession?.(params.nativeId, this.#folder(peer.name, params.from), this.#folder(peer.name, params.to));
      case 'commands': return driver.commands?.(this.#folder(peer.name, params.cwd));
      case 'generate': return driver.generate?.(params);
      case 'limits': return driver.limits?.({ fresh: params?.fresh === true }) ?? null;
      case 'resetLimits': {
        if (!driver.resetLimits) throw new Error(`${driver.name} 没有可用的额度重置`);
        return driver.resetLimits(params.reset);
      }
      case 'queryResets': {
        if (!driver.queryResets) throw new Error(`${driver.name} 不用单独查询重置`);
        return driver.queryResets();
      }
      case 'contextLimit': return driver.contextLimit?.(params.model, this.#folder(peer.name, params.cwd)) ?? null;
      case 'memoryLeft': {
        const folder = await this.#memory(peer, driver, params.cwd);
        return folder ? memoryFiles(folder) : [];
      }
      case 'memoryTaken': {
        const folder = await this.#memory(peer, driver, params.cwd);
        return folder ? forgetMemory(folder, params.names) : null;
      }
      case 'compactionSummary': return driver.compactionSummary?.(params.nativeId, this.#folder(peer.name, params.cwd)) ?? null;
      default: throw new Error(`不支持 ${method}`);
    }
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
    this.#bridges.set(secret, { peer, ref: params.ref });
    const respond = new Map<string, (answer: RequestAnswer) => void>();
    const servers: McpServer[] = (params.servers as { name: string; trusted: boolean; timeoutSeconds?: number }[]).map(server => ({
      type: 'http', name: server.name, url: `http://${address}${REMOTE_MCP_PATH}/${secret}/${encodeURIComponent(server.name)}`,
      trusted: server.trusted, ...(server.timeoutSeconds ? { timeoutSeconds: server.timeoutSeconds } : {})
    }));
    const options: OpenSessionOptions = {
      conversationId: params.conversationId, nativeId: params.nativeId, state: params.state, cwd: this.#folder(peer.name, params.cwd),
      model: params.model, effort: params.effort, fast: params.fast, permissionMode: params.permissionMode,
      ...(typeof params.compactAt === 'number' ? { compactAt: params.compactAt } : {}),
      instructions: params.instructions, mcpServers: servers, attachmentDirectory: this.#options.dataDirectory,
      remote: true, ...(params.history ? { history: params.history } : {})
    };
    const listener = (event: AgentEvent) => {
      if (this.#stopping) return;
      if (event.type === 'request') {
        const { respond: answer, ...rest } = event;
        respond.set(event.nativeId, answer);
        this.#options.machines.note(peer.id, 'claude-client.event', { ref: params.ref, event: rest });
        return;
      }
      this.#options.machines.note(peer.id, 'claude-client.event', { ref: params.ref, event });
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
    const pictures = mkdtempSync(join(this.#root(peer.name), 'pictures-'));
    peer.sessions.set(params.ref, { ref: params.ref, session, secret, respond, pictures });
    if (!this.#options.machines.find(peer.id)?.online && !peer.expiry) {
      peer.expiry = setTimeout(() => void this.#forget(peer), GONE_MS);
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

  async #list(peer: Peer, driver: AgentDriver, options: { limit: number; cwd?: string | null; query?: string; archived?: boolean }): Promise<unknown[]> {
    const root = this.#root(peer.name);
    const folders = options.cwd ? [this.#folder(peer.name, options.cwd)] : foldersIn(root);
    const lists = await Promise.all(folders.map(cwd => driver.listSessions?.({ ...options, cwd }) ?? []));
    return lists.flat().map(entry => ({ ...entry, cwd: this.#origin(peer, entry.cwd) }));
  }

  #origin(peer: Peer, folder: string): string {
    const root = this.#root(peer.name);
    if (!folder.includes(`${sep}${REMOTE_WORKSPACES}${sep}`)) return folder;
    try {
      return originOf(folder);
    } catch {
      return root;
    }
  }
}

/// A machine's name as a folder: as it is when it is one already, as the folders kept so far are;
/// otherwise what it loses is made good by a digest of the whole name. Only the characters lost
/// replaced, two Chinese names of the same length were one folder, and their sessions mixed.
export function folderName(name: string): string {
  const safe = name.replace(/[^\w.-]/g, '_');
  if (safe === name && !/^\.*$/.test(name)) return name;
  return `${safe}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

function foldersIn(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('pictures-')).map(entry => realpathSync(join(root, entry.name)));
  } catch {
    return [];
  }
}

function originOf(folder: string): string {
  return readFileSync(join(folder, '.orzen-origin'), 'utf8');
}
