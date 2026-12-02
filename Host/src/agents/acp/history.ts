import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ClientSideConnection, InitializeResponse, ListSessionsResponse, SessionInfo, SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk';
import type { AgentItemEvent, HistoryTurn, NativeHistory, NativeSessionSummary, SessionListing } from '../../contracts/agents.ts';
import { HostError } from '../../contracts/errors.ts';
import type { Log } from '../../contracts/extensions.ts';
import { withTimeout } from '../process.ts';
import { AcpUpdateMapper } from './mapping.ts';
import { connectAgent, type AcpAgentConfig } from './session.ts';

/// Close the shared history connection after sitting idle, so no idle agent process lingers.
const IDLE_CLOSE_MS = 30_000;
const LIST_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 120_000;
const MAX_PAGES = 100;

interface AcpHistoryOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  hostVersion: string;
  log: Log;
}

interface ActiveConnection {
  child: ChildProcessWithoutNullStreams;
  connection: ClientSideConnection;
  initialized: InitializeResponse;
}

/// Lists and reads an ACP agent's own sessions through standard `session/list` and `session/load`.
/// Keeps one short-lived process across back-to-back calls (such as importing every session at
/// first launch) and closes it once idle.
export class AcpHistory {
  #config: AcpAgentConfig;
  #options: AcpHistoryOptions;
  #queue: Promise<unknown> = Promise.resolve();
  #active: ActiveConnection | null = null;
  #capture: ((notification: SessionNotification) => void) | null = null;
  #idleTimer: NodeJS.Timeout | null = null;
  #summaries = new Map<string, NativeSessionSummary>();

  constructor(config: AcpAgentConfig, options: AcpHistoryOptions) {
    this.#config = config;
    this.#options = options;
  }

  /// Sessions the agent keeps, newest first. ACP has no archive.
  list(options: SessionListing): Promise<NativeSessionSummary[]> {
    if (options.archived) return Promise.resolve([]);
    return this.#enqueue(async () => {
      const { connection, initialized } = await this.#connect();
      if (!initialized.agentCapabilities?.sessionCapabilities?.list) {
        throw new HostError('unsupported', `${this.#config.name} 不能列出会话`);
      }
      const all = await this.#fetchSummaries(connection, options.cwd ?? null);
      const filtered = options.cwd
        ? await filterByFolder(all, options.cwd)
        : await excludeFolders(all, this.#config.ignoreHistoryFolders ?? []);
      return filtered.sort(newestFirst).slice(0, Math.max(0, options.limit));
    });
  }

  /// One session's replayed history, turn by turn.
  read(nativeId: string): Promise<NativeHistory> {
    return this.#enqueue(async () => {
      const { connection, initialized } = await this.#connect();
      if (!initialized.agentCapabilities?.loadSession) {
        throw new HostError('unsupported', `${this.#config.name} 不能导入会话`);
      }
      let summary = this.#summaries.get(nativeId);
      if (!summary && initialized.agentCapabilities.sessionCapabilities?.list) {
        await this.#fetchSummaries(connection, null);
        summary = this.#summaries.get(nativeId);
      }
      if (!summary) throw new HostError('not_found', `找不到这个 ${this.#config.name} 会话`);
      const updates: SessionUpdate[] = [];
      this.#capture = notification => {
        if (notification.sessionId === nativeId) updates.push(notification.update);
      };
      try {
        await withTimeout(
          connection.loadSession({ sessionId: nativeId, cwd: summary.cwd || tmpdir(), mcpServers: [] }),
          LOAD_TIMEOUT_MS,
          `读取 ${this.#config.name} 会话超时`
        );
      } catch (error) {
        throw this.#explained(error);
      } finally {
        this.#capture = null;
        if (initialized.agentCapabilities.sessionCapabilities?.close) {
          await withTimeout(connection.closeSession({ sessionId: nativeId }), 3_000).catch(() => undefined);
        }
      }
      const turns = acpTurns(updates, {
        prefix: nativeId,
        ...(this.#config.flavor?.updates ? { transform: this.#config.flavor.updates({ replay: true }) } : {})
      });
      return { ...summary, model: null, turns };
    });
  }

  async stop(): Promise<void> {
    this.#clearIdle();
    const active = this.#active;
    this.#active = null;
    if (active) active.child.kill();
  }

  /// Serializes list and load calls so replayed notifications never mix across sessions.
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      this.#clearIdle();
      try {
        return await work();
      } finally {
        this.#scheduleIdle();
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #connect(): Promise<ActiveConnection> {
    if (this.#active && this.#active.child.exitCode === null && !this.#active.child.killed) {
      return this.#active;
    }
    this.#active = null;
    const active = await connectAgent(this.#config, tmpdir(), this.#options, () => ({
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      sessionUpdate: async params => { this.#capture?.(params); }
    }));
    active.child.once('exit', () => {
      if (this.#active === active) this.#active = null;
    });
    this.#active = active;
    return active;
  }

  async #fetchSummaries(connection: ClientSideConnection, cwd: string | null): Promise<NativeSessionSummary[]> {
    const found = new Map<string, SessionInfo>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const response: ListSessionsResponse = await withTimeout(
          connection.listSessions({ ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }),
          LIST_TIMEOUT_MS,
          `列出 ${this.#config.name} 会话超时`
        );
        for (const info of response.sessions ?? []) {
          if (info.sessionId && !found.has(info.sessionId)) found.set(info.sessionId, info);
        }
        const next = typeof response.nextCursor === 'string' && response.nextCursor ? response.nextCursor : null;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch (error) {
      throw this.#explained(error);
    }
    const summaries = await Promise.all([...found.values()].map(sessionSummary));
    for (const summary of summaries) this.#summaries.set(summary.nativeId, summary);
    return summaries;
  }

  #explained(error: unknown): unknown {
    const explained = this.#config.flavor?.explain?.(error);
    return explained ? new Error(explained.message) : error;
  }

  #clearIdle(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #scheduleIdle(): void {
    this.#clearIdle();
    if (!this.#active) return;
    this.#idleTimer = setTimeout(() => { void this.stop(); }, IDLE_CLOSE_MS);
    this.#idleTimer.unref();
  }
}

/// Turns ACP `session/load` replay updates into turns, through the same mapping live updates take.
/// Adjacent `user_message_chunk` updates form one user message; once any assistant, reasoning, tool
/// or plan update arrives, the next `user_message_chunk` starts a new turn.
export function acpTurns(
  updates: Iterable<SessionUpdate>,
  options: { prefix: string; transform?: (update: SessionUpdate) => SessionUpdate | null }
): HistoryTurn[] {
  const mapper = new AcpUpdateMapper(options.prefix);
  const turns: { turn: HistoryTurn; items: Map<string, AgentItemEvent> }[] = [];
  let items = new Map<string, AgentItemEvent>();
  let current: HistoryTurn | null = null;
  let receivingUser = false;

  const add = (event: AgentItemEvent) => {
    const previous = items.get(event.nativeId);
    items.set(event.nativeId, previous ? { ...previous, ...event, data: { ...previous.data, ...event.data } } : event);
  };

  const finish = () => {
    if (!current) return;
    for (const event of mapper.finish()) if (event.type === 'item') add(event);
    turns.push({ turn: current, items });
    current = null;
    receivingUser = false;
  };

  for (const raw of updates) {
    if (raw.sessionUpdate === 'user_message_chunk') {
      const text = raw.content.type === 'text' ? raw.content.text : '';
      if (!current || !receivingUser) {
        finish();
        mapper.beginTurn();
        items = new Map();
        current = { text, status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null };
        receivingUser = true;
      } else {
        current.text += text;
      }
      continue;
    }
    const update = options.transform ? options.transform(raw) : raw;
    if (!update) continue;
    const events = mapper.map(update);
    if (!current) continue;
    if (events.some(event => event.type === 'item' || event.type === 'delta')) receivingUser = false;
    for (const event of events) if (event.type === 'item') add(event);
  }

  finish();
  return turns.map(({ turn, items }) => ({
    ...turn,
    items: [...items.values()].map(({ nativeId, parentNativeId, kind, status, data }) => ({
      nativeId, parentNativeId: parentNativeId ?? null, kind, status, data
    }))
  }));
}

async function sessionSummary(info: SessionInfo): Promise<NativeSessionSummary> {
  return {
    nativeId: info.sessionId,
    title: info.title?.trim() ?? '',
    cwd: await normalizeCwd(info.cwd ?? ''),
    createdAt: null,
    updatedAt: typeof info.updatedAt === 'string' && info.updatedAt ? info.updatedAt : null
  };
}

/// Some ACP agents (such as Antigravity 1.5.19) return URI-encoded paths (`%20` for spaces) in
/// `session/list`. Keep the original when a folder literally contains `%` and exists on disk.
export async function normalizeCwd(raw: string): Promise<string> {
  if (!raw || !raw.includes('%')) return raw;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return raw;
  }
  if (decoded === raw) return raw;
  return await stat(raw).then(() => raw, () => decoded);
}

function trimSlash(folder: string): string {
  return folder.length > 1 ? folder.replace(/\/+$/, '') : folder;
}

async function canonicalFolder(folder: string): Promise<string> {
  const trimmed = trimSlash(folder);
  return await realpath(trimmed).catch(() => trimmed);
}

async function filterByFolder(sessions: NativeSessionSummary[], cwd: string): Promise<NativeSessionSummary[]> {
  const wanted = await canonicalFolder(cwd);
  const kept: NativeSessionSummary[] = [];
  for (const session of sessions) {
    if (session.cwd && await canonicalFolder(session.cwd) === wanted) kept.push(session);
  }
  return kept;
}

async function excludeFolders(sessions: NativeSessionSummary[], ignored: string[]): Promise<NativeSessionSummary[]> {
  if (!ignored.length) return sessions;
  const roots = await Promise.all(ignored.map(canonicalFolder));
  const kept: NativeSessionSummary[] = [];
  for (const session of sessions) {
    if (!session.cwd) {
      kept.push(session);
      continue;
    }
    const folder = await canonicalFolder(session.cwd);
    if (!roots.some(root => folder === root || folder.startsWith(`${root}/`))) kept.push(session);
  }
  return kept;
}

function newestFirst(left: NativeSessionSummary, right: NativeSessionSummary): number {
  const a = left.updatedAt ? Date.parse(left.updatedAt) : Number.NaN;
  const b = right.updatedAt ? Date.parse(right.updatedAt) : Number.NaN;
  if (Number.isFinite(a) && Number.isFinite(b)) return b - a;
  if (Number.isFinite(a)) return -1;
  if (Number.isFinite(b)) return 1;
  return 0;
}
