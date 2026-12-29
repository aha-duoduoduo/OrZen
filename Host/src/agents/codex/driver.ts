import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONVERSATION_VARIABLE,
  type AgentCapabilities, type AgentCommand, type AgentDriver, type AgentProgram, type AgentEvent, type AgentSession, type AgentStatus, type AgentTrace, type BranchInput, type BranchResult,
  type ContextLimit, type GenerateInput, type NativeConfig, type NativeHistory, type NativeSessionSummary, type OpenSessionOptions, type SessionListing, type SummaryOptions, type UsageLimits, type ResetOutcome
} from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { defaultPermissionOption } from '../permissions.ts';
import { CODEX_IDLE_COMPACTION, compactionOptions } from '../compaction.ts';
import { rulesFile } from '../rules-file.ts';
import { ProbeCache, withSignIn } from '../status.ts';
import { CodexAppServer } from './client.ts';
import { BUILT_IN_COMMANDS, codexSkills, generateOnce, summarizeThread } from './commands.ts';
import { codexNativeConfig } from './config.ts';
import { codexHistory, codexSessionMetadata, codexSessions } from './history.ts';
import { CodexLimits } from './limits.ts';
import { codexContextLimit, codexItems } from './replay.ts';
import { writeHistory } from '../replay.ts';
import { occupied, subagentTaskName } from './mapping.ts';
import { codexProgram, findCodex } from './program.ts';
import { lentThread, NO_ENVIRONMENT, remoteConfig } from './remote.ts';
import { CodexSession, PERMISSION_MODE_NAMES, PERMISSION_MODES } from './session.ts';
import { CodexWork } from './work.ts';
import { errorText } from '../../contracts/errors.ts';
import { parseObject } from '../jsonl.ts';
import { lightModel } from '../light.ts';


interface CodexDriverOptions {
  executablePath: string | null;
  environment: () => Promise<NodeJS.ProcessEnv>;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
}

export class CodexDriver implements AgentDriver {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly askingMode = 'read-only';
  readonly lends = true;
  readonly projectRules = ['AGENTS.override.md', 'AGENTS.md'];
  readonly options = [defaultPermissionOption(PERMISSION_MODE_NAMES, 'full-access'), ...compactionOptions()];
  readonly capabilities: AgentCapabilities = { history: true, compactAt: true, idleCompaction: CODEX_IDLE_COMPACTION };
  #options: CodexDriverOptions;
  #server: Promise<CodexAppServer> | null = null;
  #outdated = false;
  #sessions = new Map<string, CodexSession>();
  #fastTiers = new Map<string, string>();
  #defaultListed: string | null = null;
  #parents = new Map<string, string>();
  #activeThreads = new Set<string>();
  #work: CodexWork | null = null;
  #generations = new Map<string, number>();
  #oneShots = new Map<string, (method: string, params: Record<string, any>) => void>();
  #status = new ProbeCache(() => this.#check(), status => status.available, { gone: () => this.program.version().then(version => !version, () => true) });
  #limits = new CodexLimits();
  #limitsListeners: ((limits: UsageLimits) => void)[] = [];

  readonly nativeConfig: NativeConfig;
  readonly program: AgentProgram;

  constructor(options: CodexDriverOptions) {
    this.#options = options;
    this.nativeConfig = codexNativeConfig(() => this.#ensureServer(), options.environment);
    this.program = codexProgram(options);
  }

  async status(): Promise<AgentStatus> {
    const status = await this.#status.get();
    return status.available ? withSignIn(status, await this.signedIn().catch(() => null)) : status;
  }

  async signedIn(): Promise<boolean> {
    const response = await (await this.#ensureServer()).request('account/read', { refreshToken: false });
    return Boolean(response.account) || response.requiresOpenaiAuth === false;
  }

  async #check(): Promise<AgentStatus> {
    const base: AgentStatus = {
      id: this.id, name: this.name, available: false, reason: null, version: null, models: [],
      permissionModes: PERMISSION_MODE_NAMES, capabilities: this.capabilities, commands: BUILT_IN_COMMANDS
    };
    let value: AgentStatus;
    try {
      const server = await this.#ensureServer();
      const [models, account] = await Promise.all([
        server.request('model/list', {}),
        server.request('account/read', { refreshToken: false }).catch(() => null)
      ]);
      const listed = (models.data ?? []).filter((model: Record<string, any>) => !model.hidden);
      const light = lightModel(listed.map((model: Record<string, any>) => ({ id: String(model.id), name: String(model.displayName ?? model.id) })))?.id;
      const config = (await server.request('config/read', { includeLayers: false })).config ?? {};
      const listedDefault = listed.find((model: Record<string, any>) => model.isDefault)?.id;
      this.#defaultListed = typeof listedDefault === 'string' && listedDefault ? listedDefault : null;
      const chosen = listed.some((model: Record<string, any>) => model.id === config.model) ? config.model : this.#defaultListed;
      // Filled whole before it replaces the last: a turn starting meanwhile reads the old one.
      const tiers = new Map<string, string>();
      value = {
        ...base,
        available: true,
        version: server.version,
        capabilities: {
          ...base.capabilities,
          ...(account && Object.hasOwn(account, 'account') ? { usageWindows: account.account?.type === 'chatgpt' } : {})
        },
        models: listed.map((model: Record<string, any>) => {
          const tier = (model.serviceTiers ?? []).find((entry: Record<string, unknown>) => String(entry.name).toLowerCase() === 'fast' || entry.id === 'priority');
          if (tier) tiers.set(String(model.id), String(tier.id));
          const efforts: string[] = (model.supportedReasoningEfforts ?? []).map((option: Record<string, unknown>) => String(option.reasoningEffort));
          const effort = efforts.includes(config.model_reasoning_effort) ? config.model_reasoning_effort : model.defaultReasoningEffort;
          return {
            id: String(model.id),
            name: String(model.displayName ?? model.id),
            efforts,
            ...(effort ? { defaultEffort: String(effort) } : {}),
            ...(model.id === chosen ? { default: true } : {}),
            ...(tier ? { fast: String(tier.description ?? tier.name) } : {}),
            ...(model.id === light ? { light: true } : {})
          };
        })
      };
      this.#fastTiers = tiers;
    } catch (error) {
      value = { ...base, reason: errorText(error) };
    }
    return value;
  }

  async open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    const server = await this.#ensureServer();
    const mode = PERMISSION_MODES[options.permissionMode ?? 'default'] ?? null;
    // A session for another machine does not start without knowing which servers to turn off.
    const read = await server.request('config/read', { includeLayers: false, cwd: options.cwd }).catch(error => {
      if (options.remote) throw error;
      return null;
    });
    const configured = (read?.config?.mcp_servers ?? {}) as Record<string, unknown>;
    const config = { ...mcpConfig(options, options.remote ? {} : configured), [`shell_environment_policy.set.${CONVERSATION_VARIABLE}`]: options.conversationId,
      ...(options.compactAt ? { model_auto_compact_token_limit: options.compactAt } : {}),
      ...(options.remote ? remoteConfig(configured, options) : {}) };
    const settings = {
      cwd: options.cwd,
      ...(mode ? { approvalPolicy: mode.approvalPolicy, sandbox: mode.sandbox } : {}),
      config,
      ...(options.instructions ? { developerInstructions: options.instructions } : {}),
      ...(options.remote ? NO_ENVIRONMENT : {})
    };
    const resumedGeneration = options.nativeId ? this.#bump(options.nativeId) : null;
    // Codex 0.179.0 keeps the thread's previous model when resumed without one (measured 2026-12-20).
    const resumedDefault = options.nativeId && !options.model ? await this.#defaultModel(server, options.cwd, read?.config?.model) : null;
    const response = options.nativeId
      ? await server.request('thread/resume', { threadId: options.nativeId, excludeTurns: true, ...settings, ...(resumedDefault ? { model: resumedDefault } : {}) }).catch(occupied)
      : await server.request('thread/start', settings);
    const threadId = String(response.thread.id);
    const generation = resumedGeneration !== null && threadId === options.nativeId ? resumedGeneration : this.#bump(threadId);
    await writeHistory({ history: options.history, nativeId: threadId }, listener, details => this.#options.log('codex.history.failed', details),
      history => server.request('thread/inject_items', { threadId, items: codexItems(history) }));
    const session = new CodexSession({
      threadId, cwd: options.cwd, server, emit: listener, log: this.#options.log,
      stopWork: turnIds => this.#work?.stopTurns(turnIds) ?? Promise.resolve(),
      oneTurn: turnIds => this.#work?.oneTurn(turnIds),
      threadModel: typeof response.model === 'string' ? response.model : null,
      model: options.model, effort: options.effort, fast: options.fast === true,
      defaultModel: () => this.#defaultModel(server, options.cwd),
      // A turn started before the models were first listed waits for the list.
      fastTier: async model => {
        if (!this.#fastTiers.size) await this.status().catch(() => undefined);
        return (model ? this.#fastTiers.get(model) : undefined) ?? null;
      },
      trustedServers: new Set(options.mcpServers.filter(entry => entry.trusted).map(entry => entry.name)),
      permissionMode: options.permissionMode, remote: options.remote ?? null,
      usageLimitReset: () => this.#limits.resetAt(server),
      activeSessions: () => new Set([...this.#sessions.keys(), ...this.#oneShots.keys()]),
      stillClosing: () => this.#generations.get(threadId) === generation,
      onClose: () => {
        if (this.#sessions.get(threadId) === session) this.#sessions.delete(threadId);
        this.#forgetSubagents(threadId);
        this.#retireIfIdle();
      }
    });
    this.#sessions.set(threadId, session);
    listener({ type: 'info', ...(server.version ? { version: server.version } : {}) });
    return session;
  }

  async branch({ nativeId, cwd, turns, keep }: BranchInput): Promise<BranchResult> {
    const server = await this.#ensureServer();
    for (let kept = keep; kept > 0; kept -= 1) {
      const anchor = turns[kept - 1]?.nativeTurnId;
      if (!anchor) continue;
      const fork = () => server.request('thread/fork', { threadId: nativeId, lastTurnId: anchor, cwd, excludeTurns: true });
      const response = await fork().catch(async error => {
        if (!/is archived/i.test((error as Error).message ?? '')) throw error;
        await server.request('thread/unarchive', { threadId: nativeId });
        try {
          return await fork();
        } finally {
          await server.request('thread/archive', { threadId: nativeId }).catch(() => undefined);
        }
      });
      const threadId = String(response.thread.id);
      await server.request('thread/unsubscribe', { threadId }).catch(error => {
        this.#options.log('codex.unsubscribe.failed', { threadId, error: errorText(error) });
      });
      return { nativeId: threadId, kept };
    }
    throw new Error('这个对话没有可以分支的位置');
  }

  async endWork(nativeId: string, turns?: string[]): Promise<void> {
    await (turns ? this.#work?.stopTurns(new Set(turns)) : this.#work?.stopThread(nativeId));
  }

  async deleteSession(nativeId: string): Promise<void> {
    const server = await this.#ensureServer();
    try {
      await server.request('thread/delete', { threadId: nativeId });
    } catch (error) {
      if (missing(error)) return;
      if (!forkedFrom(error)) throw error;
      await server.request('thread/archive', { threadId: nativeId }).catch(archiving => {
        if (!missing(archiving)) throw archiving;
      });
    }
  }

  async moveSession(nativeId: string, _from: string, to: string): Promise<string> {
    const server = await this.#ensureServer();
    const response = await server.request('thread/fork', { threadId: nativeId, cwd: to, excludeTurns: true });
    const threadId = String(response.thread.id);
    await server.request('thread/unsubscribe', { threadId }).catch(error => {
      this.#options.log('codex.unsubscribe.failed', { threadId, error: errorText(error) });
    });
    await this.deleteSession(nativeId);
    return threadId;
  }

  async listSessions({ limit, cwd, query, archived }: SessionListing): Promise<NativeSessionSummary[]> {
    return codexSessions(await this.#ensureServer(), limit, cwd ?? null, query ?? '', archived ?? false);
  }

  async readSession(nativeId: string): Promise<NativeHistory> {
    return codexHistory(await this.#ensureServer(), nativeId);
  }

  async sessionMetadata(nativeId: string) {
    return codexSessionMetadata(await this.#ensureServer(), nativeId);
  }

  async commands(cwd: string): Promise<AgentCommand[]> {
    const skills = await codexSkills(await this.#ensureServer(), cwd);
    return [...BUILT_IN_COMMANDS, ...skills.map(({ name, description }) => ({ name, description, skill: true as const }))];
  }

  async generate(input: GenerateInput): Promise<string> {
    const server = await this.#ensureServer();
    return generateOnce(server, input, this.#listen, input.lent ? await lentThread(server, tmpdir()) : undefined, this.#options.log);
  }

  async rulesFile(): Promise<string> {
    return rulesFile((await this.#options.environment()).CODEX_HOME || join(homedir(), '.codex'), ['AGENTS.override.md', 'AGENTS.md']);
  }

  async contextLimit(model: string | null, cwd: string): Promise<ContextLimit | null> {
    const server = await this.#ensureServer();
    const { config } = await server.request('config/read', { cwd, includeLayers: false });
    const home = (await this.#options.environment()).CODEX_HOME || join(homedir(), '.codex');
    const catalog = await readFile(join(home, 'models_cache.json'), 'utf8').then(parseObject, () => null);
    const slug = model ?? config?.model;
    return codexContextLimit(config ?? {}, (catalog?.models as Record<string, any>[] | undefined)?.find(entry => entry.slug === slug));
  }

  updated(): void {
    this.#status.forget();
    this.#defaultListed = null;
    this.#outdated = true;
    this.#retireIfIdle();
  }

  /// Codex's own default model for `cwd`: its configured `model` if set, otherwise the default
  /// entry from `model/list`.
  async #defaultModel(server: CodexAppServer, cwd: string, configured?: unknown): Promise<string | null> {
    const read = configured === undefined
      ? (await server.request('config/read', { includeLayers: false, cwd }).catch(() => null))?.config?.model
      : configured;
    if (typeof read === 'string' && read.trim()) return read.trim();
    if (this.#defaultListed === null) {
      const response = await server.request('model/list', {}).catch(() => null);
      const listed = (response?.data ?? []).filter((model: Record<string, any>) => !model.hidden);
      const found = listed.find((model: Record<string, any>) => model.isDefault)?.id;
      this.#defaultListed = typeof found === 'string' && found ? found : null;
    }
    return this.#defaultListed;
  }

  #retireIfIdle(): void {
    if (!this.#outdated || this.#sessions.size) return;
    this.#outdated = false;
    void this.stop();
  }

  /// Codex seals what a compaction leaves, for OpenAI alone to read: a thread Codex never saves,
  /// forked from this one, reads it and says it in words.
  async compactionSummary(nativeId: string, cwd: string, options?: SummaryOptions): Promise<string | null> {
    const server = await this.#ensureServer();
    return summarizeThread(server, nativeId, cwd, this.#listen, options?.timeoutMs, options?.lent ? await lentThread(server, cwd) : undefined, this.#options.log);
  }

  readonly #listen = (threadId: string, handler: (method: string, params: Record<string, any>) => void) => {
    this.#oneShots.set(threadId, handler);
    return () => this.#oneShots.delete(threadId);
  };

  async limits(): Promise<UsageLimits | null> {
    return this.#limits.read(await this.#ensureServer());
  }

  onLimits(listener: (limits: UsageLimits) => void): void {
    this.#limitsListeners.push(listener);
  }

  async resetLimits(reset: string): Promise<ResetOutcome> {
    return this.#limits.consume(await this.#ensureServer(), reset);
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (server) await (await server.catch(() => null))?.stop();
  }

  #bump(threadId: string): number {
    const next = (this.#generations.get(threadId) ?? 0) + 1;
    this.#generations.set(threadId, next);
    return next;
  }

  #linkSubagent(childId: string, parentId: string): void {
    if (!childId || !parentId || childId === parentId) return;
    this.#parents.set(childId, parentId);
    const owner = this.#owner(childId);
    if (!owner) return;
    for (const activeId of this.#activeThreads) {
      if (this.#owner(activeId) === owner) owner.subagentRunning(activeId, true);
    }
  }

  #forgetSubagents(threadId: string): void {
    for (const [child, parent] of this.#parents) {
      if (parent !== threadId) continue;
      this.#parents.delete(child);
      this.#activeThreads.delete(child);
      this.#forgetSubagents(child);
    }
  }

  #owner(threadId: string): CodexSession | undefined {
    let current: string | undefined = threadId;
    for (let depth = 0; current && depth < 8; depth += 1) {
      const session = this.#sessions.get(current);
      if (session) return session;
      current = this.#parents.get(current);
    }
    return undefined;
  }

  #ensureServer(): Promise<CodexAppServer> {
    this.#server ??= this.#startServer().catch(error => {
      this.#server = null;
      throw error;
    });
    return this.#server;
  }

  async #startServer(): Promise<CodexAppServer> {
    const executable = await findCodex(this.#options);
    if (!executable) throw new Error('未找到 codex 命令');
    const server = await CodexAppServer.start({ ...this.#options, executable });
    const work = new CodexWork(server, id => this.#parents.get(id), this.#options.log);
    this.#work = work;
    server.on('notification', (method, params) => {
      if (method === 'account/rateLimits/updated' && params.rateLimits) {
        const limits = this.#limits.report(params.rateLimits as Record<string, unknown>);
        if (limits) for (const listener of this.#limitsListeners) listener(limits);
        return;
      }
      const thread = params.thread as Record<string, unknown> | undefined;
      if (method === 'thread/started' && typeof thread?.parentThreadId === 'string') {
        this.#linkSubagent(String(thread.id), thread.parentThreadId);
        const taskName = subagentTaskName(thread);
        if (taskName) this.#owner(thread.parentThreadId)?.subagentNamed(String(thread.id), taskName);
      }
      const threadId = typeof params.threadId === 'string' ? params.threadId : null;
      if (!threadId) return;
      if (method === 'item/started' || method === 'item/completed') {
        const item = params.item as Record<string, any> | undefined;
        if (item?.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
          this.#linkSubagent(item.agentThreadId, threadId);
        } else if (item?.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds)) {
          for (const receiver of item.receiverThreadIds) if (typeof receiver === 'string') this.#linkSubagent(receiver, threadId);
        }
      }
      work.note(method, params);
      if (method === 'thread/status/changed' && !this.#sessions.has(threadId)) {
        const active = (params.status as Record<string, unknown> | undefined)?.type === 'active';
        if (active) this.#activeThreads.add(threadId);
        else this.#activeThreads.delete(threadId);
        this.#owner(threadId)?.subagentRunning(threadId, active);
        return;
      }
      if (method === 'thread/closed') {
        this.#activeThreads.delete(threadId);
        this.#owner(threadId)?.subagentRunning(threadId, false);
        this.#parents.delete(threadId);
        return;
      }
      const oneShot = this.#oneShots.get(threadId);
      if (oneShot) return oneShot(method, params);
      const session = this.#sessions.get(threadId);
      if (session) return session.handleNotification(method, params);
      if (method === 'serverRequest/resolved') this.#owner(threadId)?.handleNotification(method, params);
      else if (method === 'item/started' || method === 'item/completed') this.#owner(threadId)?.subagentItem(threadId, method, params);
    });
    server.on('request', request => {
      const threadId = typeof request.params.threadId === 'string' ? request.params.threadId : null;
      const session = threadId ? this.#owner(threadId) : undefined;
      if (session) session.handleRequest(request);
      else server.respondError(request.id, '没有对应的会话');
    });
    server.on('exit', code => {
      this.#options.log('codex.exited', { code });
      this.#server = null;
      this.#work = null;
      this.#parents.clear();
      this.#activeThreads.clear();
      for (const session of this.#sessions.values()) session.serverExited(code);
      this.#sessions.clear();
    });
    return server;
  }
}

/// The conversation's MCP servers, each told which conversation it serves: UCU says by it which
/// conversation an approval it asks for is for. The App Server, one for every conversation, starts
/// them without its own environment, and the shell's variables do not reach them (Codex 0.178,
/// 2026-12-17), so the servers of Codex's own config get it as well.
/// `configured`: the MCP servers of Codex's own config for the folder (`config/read`).
export function mcpConfig(options: OpenSessionOptions, configured: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const conversation = { [CONVERSATION_VARIABLE]: options.conversationId };
  for (const entry of options.mcpServers) {
    const prefix = `mcp_servers.${entry.name}`;
    if (entry.timeoutSeconds) config[`${prefix}.tool_timeout_sec`] = entry.timeoutSeconds;
    if (entry.type === 'http') {
      config[`${prefix}.url`] = entry.url;
      if (entry.headers) config[`${prefix}.http_headers`] = entry.headers;
    } else {
      config[`${prefix}.command`] = entry.command;
      config[`${prefix}.args`] = entry.args;
      config[`${prefix}.env`] = { ...entry.env, ...conversation };
    }
  }
  const own = new Set(options.mcpServers.map(entry => entry.name));
  for (const [name, entry] of Object.entries(configured as Record<string, { command?: unknown } | undefined>)) {
    if (!own.has(name) && typeof entry?.command === 'string') config[`mcp_servers.${name}.env.${CONVERSATION_VARIABLE}`] = options.conversationId;
  }
  return config;
}

function missing(error: unknown): boolean {
  return /not found|no rollout|does not exist|no such/i.test((error as Error).message ?? '');
}

function forkedFrom(error: unknown): boolean {
  return /forked history still references/i.test((error as Error).message ?? '');
}
