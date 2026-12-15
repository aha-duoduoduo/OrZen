import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKControlInitializeResponse, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentCapabilities, AgentCommand, AgentDriver, AgentLogin, AgentProgram, AgentEvent, AgentSession, AgentStatus, AgentTrace, BranchInput, BranchResult,
  ContextLimit, GenerateInput, LimitsRead, LoginFlow, NativeConfig, NativeHistory, NativeSessionSummary, OpenSessionOptions, ResetOutcome, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import { ClaudeAccount, planLimits, withReport, type PlanUsage, type RateLimitReport } from './limits.ts';
import type { Log, SettingSpec } from '../../contracts/extensions.ts';
import { withTimeout } from '../process.ts';
import { rulesFile } from '../rules-file.ts';
import { ProbeCache, withSignIn } from '../status.ts';
import { claudeNativeConfig } from './config.ts';
import { SESSION_VARIABLES } from './mcp.ts';
import { claudeLogin, startClaudeLogin } from './login.ts';
import { claudeProgram, findClaude } from './program.ts';
import { REMOTE_WORKSPACES } from '../../contracts/remote-channel.ts';
import { claudeTurns, sessionSummary } from './history.ts';
import { appendToRecord, lastCompactionSummary } from './replay.ts';
import { writeHistory } from '../replay.ts';
import { claudeHome, deleteSessionRecord, moveSessionRecord, projectFolder } from './session-files.ts';
import { recordedCwd, recordedSource, sessionRecord } from './transcript.ts';
import { CLAUDE_PERMISSION_MODES, defaultPermissionOption } from '../permissions.ts';
import { CLAUDE_IDLE_COMPACTION, compactionOptions } from '../compaction.ts';
import { ClaudeSession, namedModel } from './session.ts';
import { errorText } from '../../contracts/errors.ts';
import { parseObject } from '../jsonl.ts';
import { identity } from '../../identity.ts';
import { lightModel } from '../light.ts';

/// Under the SDK's own name (`sdk-ts`) its requests count about 1.7 times as much against the
/// 5-hour limit as Claude Code's own interface's (`cli`) do (anthropics/claude-code#97074); the
/// name they carry instead is the identity's (Config/identity.xcconfig).
const ENTRYPOINT = identity.claudeEntrypoint;
const OPTIONS: SettingSpec[] = [
  defaultPermissionOption(CLAUDE_PERMISSION_MODES, 'bypassPermissions'),
  ...compactionOptions(),
  { key: 'entrypoint', label: identity.claudeEntrypointLabel, description: `SDK 请求以 ${ENTRYPOINT} 的名字发出，5 小时额度按终端界面的倍率计入`, type: 'boolean', default: true },
  // Claude Code 2.1.318 writes them in English with the subagent's own model when a program asks
  // for them; only its own interface may have Haiku write them, in the task's language.
  { key: 'progressSummaries', label: '子代理进度摘要', description: '子代理面板约每 30 秒用英文写一句它在做什么，由子代理自己的模型写，会多用一些额度', type: 'boolean', default: false }
];
const PROBE_TIMEOUT_MS = 30_000;
/// How long the plan's windows read with `/usage` are kept; a read asked fresh still takes one
/// this recent, as the usage endpoint limits how often an account asks it.
const PLAN_FRESH_MS = 10 * 60_000;
const PLAN_FRESH_ASKED_MS = 60_000;
/// The sign-in is read again at most this often; asking takes a process start.
const LOGIN_FRESH_MS = 60_000;
const GENERATE_TIMEOUT_MS = 90_000;

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

interface ClaudeDriverOptions {
  executablePath: string | null;
  dataDirectory: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  /// Given each process it starts for conversations, as it starts.
  onProcess?: (child: ChildProcess) => void;
}

/// Claude Code running the user's own `claude`: their login, settings, CLAUDE.md, skills, plugins,
/// MCP servers and hooks are the ones its own interface uses. It runs through the Agent SDK.
export class ClaudeDriver implements AgentDriver {
  readonly id = 'claude-code';
  readonly name = 'Claude Code';
  readonly askingMode = 'default';
  readonly capabilities: AgentCapabilities = { history: true, declineReason: true, compactAt: true, idleCompaction: CLAUDE_IDLE_COMPACTION, titles: true, tellsRead: true };
  readonly options = OPTIONS;
  readonly nativeConfig: NativeConfig;
  #entrypoint = true;
  #progressSummaries = false;
  #loginRead: { at: number; value: Promise<AgentLogin> } | null = null;
  readonly program: AgentProgram;
  #options: ClaudeDriverOptions;
  #sdk: Sdk | null = null;
  #claudePath: string | null = null;
  #status = new ProbeCache(() => this.#probe(), status => status.available);
  #account: ClaudeAccount;
  /// The plan's windows as last read, the read itself while it runs.
  #plan: { at: number; value: Promise<UsageLimits | null> } | null = null;
  /// What that read gave, with what the sessions reported since.
  #known: UsageLimits | null = null;
  #limitsListeners: ((limits: UsageLimits) => void)[] = [];

  constructor(options: ClaudeDriverOptions) {
    this.#options = options;
    this.#account = new ClaudeAccount({ environment: options.environment, version: async () => (await this.#status.get()).version ?? null, dataDirectory: options.dataDirectory, log: options.log });
    this.program = claudeProgram(options);
    this.nativeConfig = claudeNativeConfig(async () => (await this.#resolve()).claudePath, options.environment);
  }

  async status(): Promise<AgentStatus> {
    const status = await this.#status.get();
    // Also when it does not start: signed out is one reason.
    const login = await this.login().catch(() => null);
    return { ...withSignIn(status, login?.signedIn ?? null), login };
  }

  /// The claude.ai sign-in this machine keeps.
  login(): Promise<AgentLogin> {
    if (this.#loginRead && Date.now() - this.#loginRead.at < LOGIN_FRESH_MS) return this.#loginRead.value;
    const value = this.#resolve().then(async ({ claudePath }) => claudeLogin(claudePath, await this.#options.environment()));
    this.#loginRead = { at: Date.now(), value };
    value.catch(() => { if (this.#loginRead?.value === value) this.#loginRead = null; });
    return value;
  }

  async signedIn(): Promise<boolean> {
    return (await this.login()).signedIn;
  }

  async startLogin(): Promise<LoginFlow> {
    const { claudePath } = await this.#resolve();
    const account = (await this.login().catch(() => null))?.account ?? null;
    const flow = await startClaudeLogin(claudePath, await this.#options.environment(), account);
    void flow.done.finally(() => { this.#loginRead = null; }).catch(() => undefined);
    return flow;
  }

  configure(values: Record<string, unknown>): void {
    this.#entrypoint = values.entrypoint !== false;
    this.#progressSummaries = values.progressSummaries === true;
  }

  async open(given: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    const { sdk, claudePath } = await this.#resolve();
    // Claude Code reads the record as it opens; with no session yet the record starts here.
    const written = await writeHistory(given, listener, details => this.#options.log('claude.history.failed', details),
      async history => appendToRecord(await this.#home(), given.nativeId, given.cwd, history));
    const options = { ...given, model: namedModel(given.model), ...(written ? { nativeId: written } : {}) };
    return ClaudeSession.open(options, listener, {
      query: sdk.query,
      claudePath,
      progressSummaries: this.#progressSummaries,
      environment: () => this.#sdkEnvironment(),
      log: this.#options.log,
      rateLimit: info => void this.#reported(info),
      ...(this.#options.trace ? { trace: this.#options.trace } : {}),
      ...(this.#options.onProcess ? { onProcess: this.#options.onProcess } : {})
    });
  }

  async #resolve(): Promise<{ sdk: Sdk; claudePath: string }> {
    this.#claudePath ??= await findClaude(this.#options);
    if (!this.#claudePath) throw new Error('未找到 claude 命令');
    this.#sdk ??= await import('@anthropic-ai/claude-agent-sdk');
    return { sdk: this.#sdk, claudePath: this.#claudePath };
  }

  /// The plan's usage windows, as `/usage` shows them, with Fable's own, extra usage and the resets
  /// the account was given as last asked (`queryResets`); null for API keys and cloud providers.
  /// `/usage` asks claude.ai's usage endpoint, which limits how often an account asks it, and
  /// the reset query asks the same one: a read is kept for this Mac's Host and the others that
  /// run Claude Code here, and the sessions' own reports keep its windows current in between
  /// (`onLimits`) without putting off the next.
  async limits(options?: LimitsRead): Promise<UsageLimits | null> {
    if (!this.#plan || Date.now() - this.#plan.at >= (options?.fresh ? PLAN_FRESH_ASKED_MS : PLAN_FRESH_MS)) {
      const read = this.#readPlan().then(plan => this.#known = plan);
      this.#plan = { at: Date.now(), value: read };
      read.catch(() => { if (this.#plan?.value === read) this.#plan = null; });
    }
    const plan = await this.#plan.value;
    if (!plan) return null;
    const { resets, checkedAt } = await this.#account.resets(plan.windows);
    return { ...this.#known ?? plan, resets, resetsQuery: { checkedAt } };
  }

  onLimits(listener: (limits: UsageLimits) => void): void {
    this.#limitsListeners.push(listener);
  }

  async #readPlan(): Promise<UsageLimits | null> {
    return this.#idle(async query => {
      const usage = (query as unknown as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options: object) => Promise<PlanUsage> })
        .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof usage !== 'function') return null;
      const plan = planLimits(await withTimeout(usage.call(query, { skipBehaviors: true }), PROBE_TIMEOUT_MS));
      if (!plan) return null;
      const info = await withTimeout(query.accountInfo(), PROBE_TIMEOUT_MS).catch(() => null);
      const id = [info?.email, info?.organization].filter(Boolean).join(' ');
      return { account: id ? { id, label: info?.email ?? null } : null, ...plan, checkedAt: new Date().toISOString() };
    });
  }

  /// The windows as a running session reports them, into what was read.
  async #reported(report: RateLimitReport): Promise<void> {
    const next = this.#known && withReport(this.#known, report);
    if (!next) return;
    this.#known = next;
    const { resets, checkedAt } = await this.#account.resets(next.windows, { ask: false });
    for (const listener of this.#limitsListeners) listener({ ...next, resets, resetsQuery: { checkedAt } });
  }

  queryResets(): Promise<void> {
    return this.#account.query();
  }

  resetLimits(reset: string): Promise<ResetOutcome> {
    return this.#account.claim(reset);
  }

  /// A copy of the session record up to the last entry of the last turn kept that has one.
  async branch({ nativeId, cwd, turns, keep }: BranchInput): Promise<BranchResult> {
    const { sdk } = await this.#resolve();
    for (let kept = keep; kept > 0; kept -= 1) {
      const anchor = turns[kept - 1]?.nativeTurnId;
      if (!anchor) continue;
      const forked = await sdk.forkSession(nativeId, { upToMessageId: anchor, dir: cwd });
      return { nativeId: forked.sessionId, kept };
    }
    throw new Error('这个会话没有可以分支的位置');
  }

  /// Claude Code keeps no archive.
  async listSessions({ limit, cwd, archived }: SessionListing): Promise<NativeSessionSummary[]> {
    if (archived) return [];
    const { sdk } = await this.#resolve();
    // Sessions kept here for other machines are theirs, listed there.
    const others = join(this.#options.dataDirectory, REMOTE_WORKSPACES);
    const sessions = (await sdk.listSessions({ limit, ...(cwd ? { dir: cwd } : {}) })).filter(info => cwd || !info.cwd?.startsWith(others));
    const home = await this.#home();
    return Promise.all(sessions.map(async info => ({ ...sessionSummary(info), cwd: info.cwd || await recordedCwd(home, info.sessionId) })));
  }

  /// The whole conversation, from its record: the SDK's own reading starts at the last compaction.
  async readSession(nativeId: string): Promise<NativeHistory> {
    const { sdk } = await this.#resolve();
    const info = await sdk.getSessionInfo(nativeId);
    const record = info ? await sessionRecord(await this.#home(), nativeId) : null;
    if (!info || !record) throw new Error('找不到这个 Claude Code 会话');
    const { turns, model } = await claudeTurns(record.entries);
    return { ...sessionSummary(info), cwd: info.cwd || record.cwd, model, turns, named: Boolean(info.customTitle?.trim()), ...(record.source ? { source: record.source } : {}) };
  }

  async sessionMetadata(nativeId: string) {
    const { sdk } = await this.#resolve();
    const info = await sdk.getSessionInfo(nativeId);
    if (!info) return null;
    const source = await recordedSource(await this.#home(), nativeId);
    return { named: Boolean(info.customTitle?.trim()), ...(source ? { source } : {}) };
  }

  /// As Claude Code works it out for the model, with the user's settings: no message goes to it.
  async contextLimit(model: string | null, cwd: string): Promise<ContextLimit> {
    const usage = await this.#idle(query => withTimeout(query.getContextUsage({ detail: 'summary' }), PROBE_TIMEOUT_MS), cwd, model);
    return { window: usage.maxTokens, compactAt: usage.isAutoCompactEnabled ? usage.autoCompactThreshold ?? null : null };
  }

  updated(): void {
    this.#status.forget();
  }

  async compactionSummary(nativeId: string): Promise<string | null> {
    return lastCompactionSummary(await this.#home(), nativeId);
  }

  async deleteSession(nativeId: string, _cwd?: string): Promise<void> {
    await deleteSessionRecord(await this.#home(), nativeId);
  }

  async moveSession(nativeId: string, _from: string, to: string): Promise<string> {
    await moveSessionRecord(await this.#home(), nativeId, to);
    return nativeId;
  }

  /// Claude Code's auto memory for the folder: the one its user settings name, else the memory
  /// folder beside the folder's sessions.
  async memoryFolder(cwd: string): Promise<string | null> {
    const home = await this.#home();
    const settings = await readFile(join(home, 'settings.json'), 'utf8').then(text => parseObject(text) as { autoMemoryDirectory?: unknown } | null, () => null);
    const named = typeof settings?.autoMemoryDirectory === 'string' ? settings.autoMemoryDirectory.trim() : '';
    if (named) return named.startsWith('~/') ? join(homedir(), named.slice(2)) : named;
    return join(projectFolder(home, cwd), 'memory');
  }

  /// Every Claude Code the SDK starts names the same client, as T3 Code's do (pingdotgg/t3code#28410).
  async #sdkEnvironment(): Promise<NodeJS.ProcessEnv> {
    const environment = { ...await this.#options.environment(), ...SESSION_VARIABLES };
    return this.#entrypoint ? { ...environment, CLAUDE_CODE_ENTRYPOINT: ENTRYPOINT } : environment;
  }

  /// Claude Code's folder in the environment it runs in, which may name its own.
  async #home(): Promise<string> {
    return claudeHome(await this.#options.environment());
  }

  async rulesFile(): Promise<string> {
    return rulesFile(await this.#home(), ['CLAUDE.md']);
  }

  /// Commands, skills and plugins as Claude Code loads them for a project.
  async commands(cwd: string): Promise<AgentCommand[]> {
    const init = await this.#idle(query => withTimeout(query.initializationResult(), PROBE_TIMEOUT_MS), cwd);
    return describe(init).commands;
  }

  /// One answer with no tools, no settings or hooks, and no saved session.
  async generate(input: GenerateInput): Promise<string> {
    const resolved = await this.#resolve();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), GENERATE_TIMEOUT_MS);
    const query = resolved.sdk.query({
      prompt: input.prompt,
      options: {
        pathToClaudeCodeExecutable: resolved.claudePath, env: await this.#sdkEnvironment(), cwd: tmpdir(),
        settingSources: [], tools: [], maxTurns: 1, persistSession: false, abortController: abort,
        ...(input.model ? { model: input.model } : {})
      }
    });
    try {
      for await (const message of query) {
        if (message.type !== 'result') continue;
        if (message.subtype !== 'success') throw new Error(message.errors?.join('；') || 'Claude Code 没有给出回答');
        // Signed out, out of usage or given a model it lacks, it ends "successfully" with the error
        // as the answer: "Not logged in · Please run /login" (2.1.318, 2026-12-04).
        if (message.is_error) throw new Error(message.result || 'Claude Code 没有给出回答');
        return message.result;
      }
      throw new Error('Claude Code 没有给出回答');
    } finally {
      clearTimeout(timer);
      query.close();
    }
  }

  /// Starts Claude Code with an input that never yields a message: it answers the initialize
  /// request (models, commands, account) and makes no request to the model.
  async #probe(): Promise<AgentStatus> {
    const base: AgentStatus = {
      id: this.id, name: this.name, available: false, reason: null, version: null,
      models: [], permissionModes: CLAUDE_PERMISSION_MODES, capabilities: this.capabilities, commands: []
    };
    try {
      await this.#resolve();
    } catch (error) {
      return { ...base, reason: errorText(error) };
    }
    try {
      const { init, efforts } = await this.#idle(query => withTimeout(defaultEfforts(query), PROBE_TIMEOUT_MS));
      return {
        ...base, available: true, ...describe(init, efforts),
        capabilities: {
          ...base.capabilities,
          ...(init.account ? { usageWindows: Boolean(init.account.subscriptionType) } : {})
        }
      };
    } catch (error) {
      this.#options.log('claude.probe.failed', { error: errorText(error) });
      return { ...base, reason: 'Claude Code 无法启动，请在这台主机上运行 claude 确认已登录' };
    }
  }

  /// Runs `use` against a Claude Code process that is never given a message.
  async #idle<T>(use: (query: ReturnType<Sdk['query']>) => Promise<T>, cwd?: string, model?: string | null): Promise<T> {
    const resolved = await this.#resolve();
    const named = namedModel(model);
    const abort = new AbortController();
    const idle: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(resolve => abort.signal.addEventListener('abort', () => resolve({ value: undefined, done: true }), { once: true }))
      })
    };
    const query = resolved.sdk.query({
      prompt: idle,
      options: {
        pathToClaudeCodeExecutable: resolved.claudePath,
        env: await this.#sdkEnvironment(),
        settingSources: ['user', 'project', 'local'],
        abortController: abort,
        persistSession: false,
        ...(cwd ? { cwd } : {}),
        ...(named ? { model: named } : {})
      }
    });
    try {
      return await use(query);
    } finally {
      abort.abort();
      query.close();
    }
  }
}

interface ClaudeSettings {
  effective?: { effortLevel?: unknown; modelSettings?: Record<string, { effortLevel?: unknown } | undefined> };
  applied?: { model?: string | null; effort?: string | null };
}

/// The effort Claude Code runs each model at when none is chosen, as far as its settings say it
/// without switching to the model: the model it would run now at the effort it would run it at
/// (all of Claude Code's own reckoning), the user's `modelSettings` for a model, their
/// `effortLevel`. A model's own default is known only by switching to it, and switching an idle
/// session to a model that needs usage credits (Fable 5, Fable 5.1) sends the model a request,
/// billed as extra usage (2.1.345's debug log, 2026-12-11), so those models show none.
export async function defaultEfforts(query: Pick<ReturnType<Sdk['query']>, 'initializationResult'>): Promise<{ init: SDKControlInitializeResponse; efforts: Map<string, string | null> }> {
  const init = await query.initializationResult();
  // Not in the SDK's types: the reply to get_settings, whose `applied` is what the next message runs.
  const settings = await (query as unknown as { getSettings(): Promise<ClaudeSettings> }).getSettings();
  const named = (value: unknown) => typeof value === 'string' && value ? value : null;
  const efforts = new Map<string, string | null>();
  for (const model of init.models) {
    if (!model.supportsEffort) continue;
    const resolved = model.resolvedModel ?? model.value;
    const effort = (resolved === settings.applied?.model ? named(settings.applied.effort) : null)
      ?? named(settings.effective?.modelSettings?.[resolved]?.effortLevel)
      ?? named(settings.effective?.effortLevel);
    efforts.set(model.value, effort);
  }
  return { init, efforts };
}

export function describe(init: SDKControlInitializeResponse, defaults = new Map<string, string | null>()): Pick<AgentStatus, 'version' | 'models' | 'commands'> {
  // Its "haiku" follows the user's own choice of it in Claude Code (ANTHROPIC_DEFAULT_HAIKU_MODEL).
  const light = lightModel(init.models.map(model => ({ id: model.value, name: model.displayName })))?.id;
  return {
    version: init.claude_code_version ?? null,
    models: init.models.map(model => {
      const efforts: string[] = model.supportsEffort ? [...(model.supportedEffortLevels ?? [])] : [];
      const preferred = defaults.get(model.value);
      const known = preferred && efforts.includes(preferred) ? preferred : null;
      // The default says which model it runs first: "Opus 5.5 · Best for everyday, complex tasks".
      const named = model.description?.split(' · ')[0];
      const runs = init.models.find(other => other !== model && other.displayName === named)?.value;
      return {
        id: model.value, name: model.displayName, efforts, ...(known ? { defaultEffort: known } : {}),
        ...(model.value === light ? { light: true } : {}), ...(runs ? { runs } : {})
      };
    }),
    // What Claude Code does not mark as its own is a Skill: the user's, the project's or a plugin's.
    commands: init.commands.map(command => ({ name: command.name, description: command.description, ...(command.builtin ? {} : { skill: true as const }) }))
  };
}
