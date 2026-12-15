import { execFile, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentCapabilities, AgentCommand, AgentDriver, AgentProgram, AgentEvent, AgentSession, AgentStatus, AgentTrace, BranchInput, BranchResult, ContextLimit,
  GenerateInput, NativeConfig, NativeHistory, NativeSessionSummary, OpenSessionOptions, PermissionMode, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { defaultPermissionOption } from '../permissions.ts';
import { ProbeCache } from '../status.ts';
import { piBalances } from '../balances.ts';
import { RELOAD_DESCRIPTION } from './extension/protocol.ts';
import { piNativeConfig } from './config.ts';
import { findPi, piProgram } from './program.ts';
import { piHistory, piSessions } from './history.ts';
import { agentDirectory, deleteSession, moveSession } from './sessions.ts';
import { appendToSession, forkPoint, lastCompactionSummary, piContextLimit } from './replay.ts';
import { writeHistory } from '../replay.ts';
import { PiRpc } from './rpc.ts';
import { PiSession } from './session.ts';
import { errorText } from '../../contracts/errors.ts';
import { rulesFile } from '../rules-file.ts';
import { parseObject } from '../jsonl.ts';
import { lightModel } from '../light.ts';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const GENERATE_TIMEOUT_MS = 90_000;
/// Commands the adapter runs through Pi's RPC rather than as a prompt.
const BUILT_IN_COMMANDS: AgentCommand[] = [{ name: 'compact', description: '压缩上下文' }, { name: 'reload', description: RELOAD_DESCRIPTION }];

interface PiDriverOptions {
  executablePath: string | null;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  /// Given each process it starts for conversations, as it starts.
  onProcess?: (child: ChildProcess) => void;
}

/// Pi through its RPC mode, running the user's own `pi`: their logins, models, settings,
/// extensions and skills apply, and sessions are stored in `~/.pi` as in a terminal. Models are
/// named `provider/model`.
const PERMISSION_MODES: PermissionMode[] = [
  { id: 'default', name: '直接执行', description: 'Pi 默认不询问，工具直接执行' },
  { id: 'ask', name: '逐项确认', description: '修改文件、运行命令前先问你' }
];

export class PiDriver implements AgentDriver {
  readonly id = 'pi';
  readonly options = [defaultPermissionOption(PERMISSION_MODES, 'default')];
  readonly name = 'Pi';
  readonly askingMode = 'ask';
  readonly capabilities: AgentCapabilities = { history: true };
  #options: PiDriverOptions;
  #executable: string | null = null;
  #status = new ProbeCache(() => this.#check(), status => status.available);

  readonly nativeConfig: NativeConfig;
  readonly program: AgentProgram;

  constructor(options: PiDriverOptions) {
    this.#options = options;
    this.program = piProgram(options);
    this.nativeConfig = piNativeConfig(options.environment);
  }

  /// Pi reads the first of these in its folder.
  async rulesFile(): Promise<string> {
    return rulesFile(await this.directory(), ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']);
  }

  async directory(): Promise<string> {
    return agentDirectory(await this.#options.environment());
  }

  async #sessionsFolder(): Promise<string> {
    return join(await this.directory(), 'sessions');
  }

  status(): Promise<AgentStatus> {
    return this.#status.get();
  }

  /// Pi has a model to use once it is signed in to a provider or has one set up.
  async signedIn(): Promise<boolean | null> {
    const status = await this.status();
    return status.version ? status.models.length > 0 : null;
  }

  async #check(): Promise<AgentStatus> {
    const base: AgentStatus = {
      id: this.id, name: this.name, available: false, reason: null, version: null, models: [],
      permissionModes: PERMISSION_MODES,
      capabilities: this.capabilities, commands: BUILT_IN_COMMANDS
    };
    let value: AgentStatus;
    try {
      const executable = await this.#resolve();
      const environment = await this.#options.environment();
      const { stdout } = await promisify(execFile)(executable, ['--version'], { env: environment, timeout: 15_000 });
      // A session that is never saved answers what models and commands this machine's Pi has.
      const rpc = await this.#probe(tmpdir());
      try {
        const [{ models }, { commands }, state, startsAt] = await Promise.all([
          rpc.command('get_available_models'), rpc.command('get_commands'), rpc.command('get_state'), thinkingDefaults(agentDirectory(environment))
        ]);
        // The model the probe's session started with is the one any session starts with.
        const starting = (model: Record<string, any>) => model.provider === state?.model?.provider && model.id === state?.model?.id;
        const light = lightModel<{ id: string; name: string; model: Record<string, any> }>(models.map((model: Record<string, any>) => ({ id: String(model.id), name: String(model.name ?? model.id), model })))?.model;
        value = {
          ...base,
          available: models.length > 0,
          reason: models.length ? null : 'Pi 没有可用的模型：在这台主机上运行 pi，用 /login 登录或配置模型',
          version: stdout.trim() || null,
          models: models.map((model: Record<string, any>) => {
            const efforts = thinkingLevels(model);
            return {
              id: `${model.provider}/${model.id}`, name: String(model.name ?? model.id), efforts,
              ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
              ...(efforts.length ? { defaultEffort: settled(startsAt(`${model.provider}/${model.id}`), efforts) } : {}),
              ...(model === light ? { light: true } : {}),
              ...(starting(model) ? { default: true } : {})
            };
          }),
          commands: [...BUILT_IN_COMMANDS, ...described(commands)]
        };
      } finally {
        await rpc.stop();
      }
    } catch (error) {
      value = { ...base, reason: errorText(error) };
    }
    return value;
  }

  /// Pi forks a session from a user message, leaving that message and what follows out; keeping
  /// every turn is a clone.
  async branch({ nativeId, cwd, turns, keep }: BranchInput): Promise<BranchResult> {
    const rpc = await PiRpc.start({
      executable: await this.#resolve(), args: ['--session-id', nativeId, '--no-extensions'], cwd,
      env: await this.#options.environment(), log: this.#options.log
    });
    try {
      const dropped = turns[keep];
      if (dropped && !dropped.nativeTurnId) throw new Error('这一轮没有记录在 Pi 会话中的位置');
      const directory = await this.#sessionsFolder();
      const response = dropped
        ? await rpc.command('fork', { entryId: await forkPoint(directory, nativeId, dropped.nativeTurnId!) })
        : await rpc.command('clone');
      if (response?.cancelled) throw new Error('Pi 取消了分支');
      const state = await rpc.command('get_state');
      return { nativeId: String(state.sessionId), kept: keep };
    } finally {
      await rpc.stop();
    }
  }

  /// Pi keeps no archive.
  async listSessions({ limit, cwd, archived }: SessionListing): Promise<NativeSessionSummary[]> {
    if (archived) return [];
    return piSessions(await this.#sessionsFolder(), limit, cwd ?? null);
  }

  async readSession(nativeId: string): Promise<NativeHistory> {
    return piHistory(await this.#sessionsFolder(), nativeId);
  }

  async deleteSession(nativeId: string): Promise<void> {
    await deleteSession(await this.#sessionsFolder(), nativeId);
  }

  async moveSession(nativeId: string, _from: string, to: string): Promise<string> {
    await moveSession(await this.#sessionsFolder(), nativeId, to);
    return nativeId;
  }

  /// Pi has no plan of its own; the gateways its providers use may report a balance.
  async limits(): Promise<UsageLimits | null> {
    const environment = await this.#options.environment();
    const balances = await piBalances(agentDirectory(environment), environment);
    return balances.length ? { plan: null, windows: [], balances, checkedAt: new Date().toISOString() } : null;
  }

  /// Extension commands, prompt templates and skills as Pi loads them for a project.
  async commands(cwd: string): Promise<AgentCommand[]> {
    const rpc = await this.#probe(cwd);
    try {
      return [...BUILT_IN_COMMANDS, ...described((await rpc.command('get_commands')).commands)];
    } finally {
      await rpc.stop();
    }
  }

  /// One answer in print mode, with no tools, extensions or saved session.
  async generate(input: GenerateInput): Promise<string> {
    const args = ['-p', '--no-session', '--no-tools', '--no-extensions', ...(input.model ? ['--model', input.model] : []), input.prompt];
    const running = promisify(execFile)(await this.#resolve(), args, {
      env: await this.#options.environment(), cwd: tmpdir(), timeout: GENERATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024
    });
    // Print mode reads piped input as part of the prompt; with the pipe left open it waits forever.
    // A Pi that has exited already makes closing it an error, told by how Pi ended, not the Host's.
    running.child.stdin?.on('error', () => undefined);
    running.child.stdin?.end();
    return (await running).stdout.trim();
  }

  async #probe(cwd: string): Promise<PiRpc> {
    return PiRpc.start({ executable: await this.#resolve(), args: ['--no-session'], cwd, env: await this.#options.environment(), log: this.#options.log });
  }

  async open(given: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    // Pi reads the session's file as it starts.
    const written = await writeHistory(given, listener, details => this.#options.log('pi.history.failed', details),
      async history => appendToSession(await this.#sessionsFolder(), given.nativeId, given.cwd, history));
    const options = written ? { ...given, nativeId: written } : given;
    const session = await PiSession.open(options, listener, {
      executable: await this.#resolve(), environment: this.#options.environment, log: this.#options.log,
      ...(this.#options.trace ? { trace: this.#options.trace } : {}),
      ...(this.#options.onProcess ? { onProcess: this.#options.onProcess } : {})
    });
    const version = this.#status.last?.version;
    if (version) listener({ type: 'info', version });
    return session;
  }

  async contextLimit(model: string | null, cwd: string): Promise<ContextLimit> {
    const directory = agentDirectory(await this.#options.environment());
    const settings = (file: string) => readFile(file, 'utf8').then(text => parseObject(text) ?? {}, () => ({}));
    const { models } = await this.status();
    return piContextLimit(
      await settings(join(directory, 'settings.json')), await settings(join(cwd, '.pi', 'settings.json')),
      model, id => models.find(entry => entry.id === id)?.contextWindow
    );
  }

  updated(): void {
    this.#status.forget();
  }

  async compactionSummary(nativeId: string): Promise<string | null> {
    return lastCompactionSummary(await this.#sessionsFolder(), nativeId);
  }

  async #resolve(): Promise<string> {
    this.#executable ??= await findPi(this.#options);
    if (!this.#executable) throw new Error('未找到 pi 命令');
    return this.#executable;
  }
}

function described(commands: Record<string, any>[]): AgentCommand[] {
  return commands.map(command => ({
    name: String(command.name), description: String(command.description ?? ''), ...(command.source === 'skill' ? { skill: true as const } : {})
  }));
}

/// The level Pi starts a model at when none is chosen: the one its settings give that model
/// (`modelThinkingLevels`), else their default, else medium.
async function thinkingDefaults(directory: string): Promise<(model: string) => string> {
  let settings: { defaultThinkingLevel?: unknown; modelThinkingLevels?: Record<string, unknown> } = {};
  try {
    settings = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
  } catch { /* none set */ }
  const fallback = typeof settings.defaultThinkingLevel === 'string' ? settings.defaultThinkingLevel : 'medium';
  return model => {
    const own = settings.modelThinkingLevels?.[model];
    return typeof own === 'string' ? own : fallback;
  };
}

/// The level a model thinks at when `level` is asked of it, as Pi settles it: that one when the
/// model has it, else the nearest higher one it has, else the nearest lower. A model offering low,
/// high and max thinks at high when Pi's default, medium, is asked.
function settled(level: string, efforts: string[]): string {
  const asked = THINKING_LEVELS.indexOf(level);
  const order = asked === -1 ? [] : [...THINKING_LEVELS.slice(asked), ...THINKING_LEVELS.slice(0, asked).reverse()];
  return order.find(candidate => efforts.includes(candidate)) ?? efforts[0]!;
}

/// The thinking levels Pi offers for a model, worked out as Pi does: none for a model that does not
/// reason; a level its map sets to null is left out, and `xhigh` and `max` only when it maps them.
function thinkingLevels(model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }): string[] {
  if (!model.reasoning) return [];
  const map = model.thinkingLevelMap ?? {};
  return THINKING_LEVELS.filter(level => map[level] !== null && (!['xhigh', 'max'].includes(level) || map[level] !== undefined));
}
