import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compacted, CONVERSATION_VARIABLE, type AgentEvent, type AgentSession, type AgentSettings, type AgentTrace, type AgentTurnInput, type OpenSessionOptions } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import { parseCommand } from '../commands.ts';
import { classifyTool, permissionAction } from '../tools.ts';
import { BACKGROUND_STATUS, IMPLAUSIBLE_USAGE, PERMISSION_TITLE, QUESTION_TITLE, QUESTION_TOOL, RELOAD_DESCRIPTION } from './extension/protocol.ts';
import { answersByQuestion, askedQuestions } from '../questions.ts';
import { PiEventMapper } from './mapping.ts';
import { PiRpc, type PiRecord } from './rpc.ts';
import { agentDirectory } from './sessions.ts';
import { fileNote, isImage } from '../attachments.ts';
import { exitEvents } from '../process.ts';
import { errorText } from '../../contracts/errors.ts';
import { parseObject } from '../jsonl.ts';

const BRIDGE = fileURLToPath(new URL('./extension/bridge.ts', import.meta.url));
const BACKGROUND_BASH = fileURLToPath(new URL('./extension/background-bash.ts', import.meta.url));
const QUESTION = fileURLToPath(new URL('./extension/question.ts', import.meta.url));

interface PiSessionDependencies {
  executable: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
  /// The user's own instructions for Pi here, given to a session another machine borrows, which
  /// reads no instruction files (`--no-context-files`).
  rules?: string;
  defaultModel?: () => Promise<string | null>;
}

export class PiSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  model: string | null;
  #rpc: PiRpc;
  #emit: (event: AgentEvent) => void;
  #mapper: PiEventMapper;
  #log: Log;
  #running = false;
  #compacting = false;
  #compactAborted = false;
  #held: Promise<Record<string, unknown>>[] = [];
  #steered: Promise<Record<string, unknown>>[] = [];
  #ending = false;
  #background = 0;
  #allowed = new Set<string>();
  #pending = new Map<string, string>();
  /// How many user messages the session had when this turn's prompt went in; the next one is the
  /// turn's start, where a fork drops this turn and everything after it.
  #userMessages: number | null = null;

  get backgroundWork(): boolean {
    return this.#background > 0;
  }

  private constructor(nativeId: string, rpc: PiRpc, emit: (event: AgentEvent) => void, log: Log, model: string | null) {
    this.nativeId = nativeId;
    this.#rpc = rpc;
    this.#emit = emit;
    this.#log = log;
    this.model = model;
    this.#mapper = new PiEventMapper(`${nativeId.slice(0, 8)}-${randomUUID().slice(0, 6)}`);
    rpc.on('event', record => this.#event(record));
    rpc.on('exit', code => this.#exited(code));
  }

  static async open(options: OpenSessionOptions, emit: (event: AgentEvent) => void, dependencies: PiSessionDependencies): Promise<PiSession> {
    const nativeId = options.nativeId ?? randomUUID();
    const args = ['--session-id', nativeId, '-e', BRIDGE, '-e', QUESTION, ...(options.remote ? remoteArguments(options.mcpServers) : ['-e', BACKGROUND_BASH])];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--thinking', options.effort);
    if (options.instructions) args.push('--append-system-prompt', options.instructions);
    const env = await dependencies.environment();
    const lentDir = options.remote ? lentAgentDirectory(options.cwd, agentDirectory(env)) : null;
    const rpc = await PiRpc.start({
      executable: dependencies.executable, args, cwd: options.cwd, log: dependencies.log,
      ...(dependencies.trace ? { trace: dependencies.trace } : {}),
      ...(dependencies.onProcess ? { onProcess: dependencies.onProcess } : {}),
      env: {
        ...env,
        ...(lentDir ? { PI_CODING_AGENT_DIR: lentDir } : {}),
        [CONVERSATION_VARIABLE]: options.conversationId,
        ORZEN_MCP_SERVERS: JSON.stringify(options.mcpServers),
        ORZEN_PI_ASK: options.permissionMode === 'ask' ? '1' : '0',
        ...(dependencies.rules ? { ORZEN_PI_RULES: dependencies.rules } : {}),
        // Python holds back its output when it is not writing to a terminal, so a long script would
        // show nothing while it runs, and look stuck.
        PYTHONUNBUFFERED: '1'
      }
    });
    // What extensions say as the session starts, such as a status for the footer, comes before
    // the session listens.
    const early: PiRecord[] = [];
    const keep = (record: PiRecord) => { if (record.type === 'extension_ui_request') early.push(record); };
    rpc.on('event', keep);
    try {
      const state = await rpc.command('get_state');
      let model = state?.model?.provider && state.model.provider !== 'unknown' ? `${state.model.provider}/${state.model.id}` : null;
      // Pi 1.10.0 restores the session's previous model when opened by --session-id without --model
      // (measured 2026-12-20). Switch back to Pi's configured or initial default model when resuming
      // as "default", and re-apply explicit effort since set_model resets thinking level to the new
      // model's default.
      if (options.nativeId && !options.model) {
        const target = await defaultPiModel(rpc, agentDirectory(env), options.cwd, Boolean(options.remote), dependencies.defaultModel);
        if (target && `${target.provider}/${target.modelId}` !== model) {
          try {
            const switched = await rpc.command('set_model', target);
            model = switched?.provider ? `${switched.provider}/${switched.id}` : `${target.provider}/${target.modelId}`;
            if (options.effort) await rpc.command('set_thinking_level', { level: options.effort });
          } catch (error) {
            dependencies.log('pi.defaultModel.failed', { nativeId, target: `${target.provider}/${target.modelId}`, error: errorText(error) });
          }
        }
      }
      const session = new PiSession(nativeId, rpc, emit, dependencies.log, model);
      rpc.off('event', keep);
      for (const record of early) session.#dialog(record);
      return session;
    } catch (error) {
      await rpc.stop();
      throw error;
    }
  }

  async send(input: AgentTurnInput): Promise<void> {
    this.#mapper.beginTurn();
    this.#held = [];
    this.#steered = [];
    this.#userMessages ??= await this.#forkPoints().then(points => points?.length ?? null);
    this.#running = true;
    const command = parseCommand(input.text);
    if (command?.name === 'compact') {
      this.#compacting = true;
      this.#compactAborted = false;
      void this.#compact(command.rest);
      return;
    }
    if (command?.name === 'reload') {
      const failed = await this.#rpc.command('prompt', { message: '/reload' }).then(() => null, (error: unknown) => error);
      this.#emit({
        type: 'item', nativeId: `pi-reload-${randomUUID()}`, kind: 'notice', status: 'completed',
        data: failed
          ? { text: `Pi 没有重新加载：${errorText(failed)}`, level: 'warning' }
          : { text: `已${RELOAD_DESCRIPTION}`, level: 'info' }
      });
      this.#settled({ aborted: false });
      return;
    }
    const response = await this.#rpc.command('prompt', { ...await message(input), streamingBehavior: 'followUp' }).catch(error => {
      this.#running = false;
      throw error;
    });
    if (response?.disposition === 'handled') this.#settled({ aborted: false });
  }

  async steer(input: AgentTurnInput): Promise<void> {
    const sent = message(input);
    if (this.#compacting) {
      this.#held.push(sent);
      try {
        await sent;
      } catch (error) {
        this.#held = this.#held.filter(item => item !== sent);
        throw error;
      }
      return;
    }
    this.#steered.push(sent);
    await this.#rpc.command('steer', await sent);
  }

  async interrupt(): Promise<void> {
    if (!this.#running) return;
    if (this.#compacting) this.#compactAborted = true;
    await this.#rpc.command('abort');
  }

  async #compact(instructions: string): Promise<void> {
    let failed: unknown = null;
    try {
      // Pi's `compact` RPC stays pending until the model finishes summarizing, which often runs
      // past the 60s default command timeout on long sessions; wait for Pi's own reply or exit.
      await this.#rpc.command('compact', instructions ? { customInstructions: instructions } : {}, null);
    } catch (error) {
      failed = error;
    }
    const aborted = this.#compactAborted;
    this.#compacting = false;
    this.#compactAborted = false;
    if (!this.#running || !this.#rpc.alive) {
      this.#held = [];
      return;
    }
    if (failed && !aborted) {
      // Pi declines to compact a short session; that is an answer, not a failed turn.
      this.#emit({
        type: 'item', nativeId: `pi-compact-${randomUUID()}`, kind: 'notice', status: 'completed',
        data: { text: `Pi 没有压缩：${errorText(failed)}`, level: 'info' }
      });
    }
    this.#settled({ aborted });
  }

  /// Model and thinking level change in place; the permission mode is fixed when Pi starts, and
  /// so is going back to Pi's own model or level, which RPC cannot unset.
  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.model === null || settings.effort === null) return 'restart';
    if (settings.model) {
      const [provider, ...rest] = settings.model.split('/');
      const model = await this.#rpc.command('set_model', rest.length ? { provider, modelId: rest.join('/') } : { modelId: provider });
      this.model = model?.provider ? `${model.provider}/${model.id}` : settings.model;
    }
    if (settings.effort) await this.#rpc.command('set_thinking_level', { level: settings.effort });
    return settings.permissionMode !== undefined ? 'restart' : 'applied';
  }

  async close(): Promise<void> {
    await this.#rpc.stop();
  }

  #event(record: PiRecord): void {
    if (record.type === 'extension_ui_request') return this.#dialog(record);
    if (record.type === 'agent_settled') return this.#settled(record);
    if (record.type === 'compaction_end' && this.#compacting && record.aborted === true) this.#compactAborted = true;
    if (record.type === 'message_end' && record.message?.[IMPLAUSIBLE_USAGE]) {
      this.#log('pi.usage.implausible', { model: `${record.message.provider}/${record.message.model}`, reported: record.message[IMPLAUSIBLE_USAGE] });
    }
    if (record.type === 'agent_start' && !this.#running) {
      this.#mapper.beginTurn();
      this.#running = true;
      this.#emit({ type: 'turnStarted' });
    }
    for (const event of this.#mapper.map(record)) {
      this.#emit(event);
      if (compacted(event)) this.#reportContext();
    }
  }

  #settled(record: PiRecord): void {
    if (!this.#running || this.#ending) return;
    this.#ending = true;
    void this.#end(record);
  }

  async #end(record: PiRecord): Promise<void> {
    const points = await this.#forkPoints();
    const left: Record<string, unknown>[] = [];
    try {
      if (this.#held.length && !record.aborted) {
        left.push(...await Promise.all(this.#held));
        this.#held = [];
      }
      while (this.#steered.length && !record.aborted) {
        const steered = await Promise.all(this.#steered);
        this.#steered = [];
        const queued = await this.#rpc.command('clear_queue');
        left.push(...steered.slice(steered.length - (Array.isArray(queued?.steering) ? queued.steering.length : 0)));
      }
      if (left.length) {
        this.#log('pi.turn.continues', { joined: left.length });
        this.#ending = false;
        const [first, ...rest] = left;
        const response = await this.#rpc.command('prompt', { ...first, streamingBehavior: 'followUp' });
        for (const next of rest) {
          this.#steered.push(Promise.resolve(next));
          await this.#rpc.command('steer', next);
        }
        if (response?.disposition === 'handled') this.#settled({ aborted: false });
        return;
      }
    } catch (error) {
      this.#log('pi.late.failed', { error: errorText(error) });
    }
    this.#held = [];
    this.#steered = [];
    this.#running = false;
    this.#ending = false;
    for (const [id, nativeId] of this.#pending) {
      this.#emit({ type: 'requestCancelled', nativeId });
      this.#pending.delete(id);
    }
    const counted = this.#userMessages;
    this.#userMessages = points?.length ?? null;
    this.#emit({ ...this.#mapper.settled(record), nativeTurnId: counted !== null ? points?.[counted]?.entryId ?? null : null });
    this.#reportContext();
  }

  #reportContext(): void {
    void this.#rpc.command('get_session_stats').then(stats => {
      const usage = stats?.contextUsage;
      if (usage?.tokens && usage.contextWindow) this.#emit({ type: 'info', context: { usedTokens: usage.tokens, maxTokens: usage.contextWindow } });
    }, () => undefined);
  }

  /// The session's user messages in order, by the entry a fork starts from; null when Pi cannot say.
  async #forkPoints(): Promise<{ entryId: string }[] | null> {
    const response = await this.#rpc.command('get_fork_messages').catch(() => null);
    return Array.isArray(response?.messages) ? response.messages : null;
  }

  #dialog(record: PiRecord): void {
    if (record.method === 'setStatus' && record.statusKey === BACKGROUND_STATUS) {
      const before = this.backgroundWork;
      this.#background = Number(record.statusText) || 0;
      if (this.backgroundWork !== before) this.#emit({ type: 'info', background: this.backgroundWork });
      return;
    }
    if (record.method === 'setStatus' && typeof record.statusKey === 'string') {
      const text = typeof record.statusText === 'string' && record.statusText.trim() ? record.statusText.trim() : null;
      this.#emit({ type: 'info', status: { key: record.statusKey, text } });
      return;
    }
    if (record.method === 'notify' && typeof record.message === 'string' && record.message.trim()) {
      const level = ['warning', 'error'].includes(String(record.notifyType)) ? String(record.notifyType) : 'info';
      this.#emit({ type: 'item', nativeId: `pi-notify-${record.id}`, kind: 'notice', status: 'completed', data: { text: record.message.trim(), level } });
      return;
    }
    const reply = (fields: Record<string, unknown>) => this.#rpc.send({ type: 'extension_ui_response', id: record.id, ...fields });
    if (!['select', 'confirm', 'input', 'editor'].includes(record.method)) return;
    if (record.method === 'confirm' && record.title === PERMISSION_TITLE) return this.#permission(record, reply);
    if (record.method === 'input' && record.title === QUESTION_TITLE) return this.#question(record, reply);
    this.#log('pi.dialog.cancelled', { method: record.method, title: record.title });
    reply({ cancelled: true });
  }

  #permission(record: PiRecord, reply: (fields: Record<string, unknown>) => void): void {
    const { tool, input } = JSON.parse(String(record.message ?? '{}')) as { tool: string; input: unknown };
    if (this.#allowed.has(tool)) {
      reply({ confirmed: true });
      return;
    }
    const nativeId = `pi-dialog-${record.id}`;
    this.#pending.set(String(record.id), nativeId);
    this.#emit({
      type: 'request', nativeId,
      data: { request: 'permission', action: permissionAction(classifyTool(tool, input).kind), tool, input, canAllowForSession: true },
      respond: (answer: RequestAnswer) => {
        if (!this.#pending.delete(String(record.id))) return;
        const decision = 'decision' in answer ? answer.decision : 'deny';
        if (decision === 'allowForSession') this.#allowed.add(tool);
        reply({ confirmed: decision !== 'deny' });
      }
    });
  }

  /// The questions come as the dialog's placeholder; the answers go back keyed by the question's
  /// words, and what the user wrote instead of choosing as the message.
  #question(record: PiRecord, reply: (fields: Record<string, unknown>) => void): void {
    const questions = askedQuestions({ questions: JSON.parse(String(record.placeholder ?? '[]')) });
    const nativeId = `pi-dialog-${record.id}`;
    this.#pending.set(String(record.id), nativeId);
    this.#emit({
      type: 'request', nativeId,
      data: { request: 'question', questions },
      respond: (answer: RequestAnswer) => {
        if (!this.#pending.delete(String(record.id))) return;
        const value = 'answers' in answer ? { answers: answersByQuestion(questions, answer.answers) } : { message: 'message' in answer ? answer.message ?? '' : '' };
        reply({ value: JSON.stringify(value) });
      }
    });
  }

  #exited(code: number | null): void {
    const running = this.#running;
    this.#running = false;
    this.#compacting = false;
    this.#compactAborted = false;
    this.#held = [];
    this.#steered = [];
    for (const event of exitEvents('Pi', code, { running })) this.#emit(event);
  }
}

async function message(input: AgentTurnInput): Promise<Record<string, unknown>> {
  const files = input.attachments.filter(attachment => !isImage(attachment)).map(fileNote);
  const images = await Promise.all(input.attachments.filter(attachment => isImage(attachment)).map(async image => ({
    type: 'image', mimeType: image.mimeType, data: await readFile(image.path, 'base64')
  })));
  return {
    message: [...input.context, ...files, input.text.trim()].filter(Boolean).join('\n\n'),
    ...(images.length ? { images } : {})
  };
}

/// Pi for another machine (`OpenSessionOptions.remote`): none of its own tools, skills or instruction
/// files, whose files are here; of the tools, only the question and those of the MCP servers that
/// machine gives (its `machine` tools for files and commands). Pi 1.10.0 then leaves out the tools
/// of the MCP servers configured here as well, and the tools of extensions installed here
/// (2026-12-18). Pi's own background-bash extension (`background-bash.ts`) is not loaded; commands
/// are run and managed by the borrowing machine's `machine` tools. No extension installed here is
/// loaded, their hooks and commands being this machine's: of its own,
/// only its MCP support (`builtin:mcp`), which `--no-extensions` turns off with the rest; those
/// given with `-e` still load (1.10.0, measured 2026-12-18).
export function remoteArguments(servers: OpenSessionOptions['mcpServers']): string[] {
  const tools = [QUESTION_TOOL, ...servers.map(server => `mcp__${server.name.replace(/[^A-Za-z0-9_]/g, '_')}__*`)];
  return ['--no-builtin-tools', '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-extensions', '-e', 'builtin:mcp', '--tools', tools.join(',')];
}

const SHARED_LENT_AGENT_ENTRIES = ['auth.json', 'models.json', 'settings.json', 'sessions'] as const;
const EMPTY_LENT_MCP_JSON = `${JSON.stringify({ mcpServers: {}, autoEnableCodemode: false })}\n`;

/// An agent directory for a lent session that symlinks only the shared auth, models, settings and
/// sessions entries to the lender's real Pi directory while replacing `mcp.json` with an empty one,
/// so `builtin:mcp` never starts or shadows any MCP server configured on the lender. Existing
/// symlinks already pointing at the right target are left untouched so concurrent lent sessions in
/// the same folder do not disrupt one another.
export function lentAgentDirectory(cwd: string, real: string): string {
  const folder = join(cwd, '.orzen-pi-agent');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(real, 'sessions'), { recursive: true });
  for (const name of SHARED_LENT_AGENT_ENTRIES) {
    const link = join(folder, name);
    const target = join(real, name);
    const current = readlinkSafe(link);
    if (existsSync(target)) {
      if (current === target) continue;
      if (current !== null || lstatSafe(link)) rmSync(link, { recursive: true, force: true });
      symlinkSync(target, link);
    } else if (current !== null) {
      rmSync(link, { force: true });
    }
  }
  const mcpPath = join(folder, 'mcp.json');
  if (readFileSafe(mcpPath) !== EMPTY_LENT_MCP_JSON) {
    writeFileSync(mcpPath, EMPTY_LENT_MCP_JSON);
  }
  return folder;
}

function readlinkSafe(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function readFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function lstatSafe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultPiModel(
  rpc: PiRpc,
  agentDir: string,
  cwd: string,
  remote: boolean,
  fallback?: () => Promise<string | null>
): Promise<{ provider: string; modelId: string } | null> {
  const readSettings = (file: string) => readFile(file, 'utf8').then(text => parseObject(text) ?? {}, () => ({}));
  const merged = {
    ...await readSettings(join(agentDir, 'settings.json')),
    ...(remote ? {} : await readSettings(join(cwd, '.pi', 'settings.json')))
  } as { defaultProvider?: unknown; defaultModel?: unknown };
  const provider = typeof merged.defaultProvider === 'string' && merged.defaultProvider.trim() ? merged.defaultProvider.trim() : null;
  const modelId = typeof merged.defaultModel === 'string' && merged.defaultModel.trim() ? merged.defaultModel.trim() : null;
  if (provider && modelId) {
    const listed = await rpc.command('get_available_models').then(response => Array.isArray(response?.models) ? response.models : [], () => []);
    if (listed.some((entry: Record<string, unknown>) => entry?.provider === provider && entry?.id === modelId)) {
      return { provider, modelId };
    }
  }
  const initial = await fallback?.().catch(() => null);
  if (!initial) return null;
  const [fallbackProvider, ...rest] = initial.split('/');
  return fallbackProvider && rest.length ? { provider: fallbackProvider, modelId: rest.join('/') } : null;
}
