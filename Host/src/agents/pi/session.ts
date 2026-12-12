import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compacted, CONVERSATION_VARIABLE, type AgentEvent, type AgentSession, type AgentSettings, type AgentTrace, type AgentTurnInput, type OpenSessionOptions } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import { parseCommand } from '../commands.ts';
import { classifyTool, permissionAction } from '../tools.ts';
import { BACKGROUND_STATUS, IMPLAUSIBLE_USAGE, PERMISSION_TITLE, QUESTION_TITLE, RELOAD_DESCRIPTION } from './extension/protocol.ts';
import { answersByQuestion, askedQuestions } from '../questions.ts';
import { PiEventMapper } from './mapping.ts';
import { PiRpc, type PiRecord } from './rpc.ts';
import { fileNote, isImage } from '../attachments.ts';
import { exitEvents } from '../process.ts';
import { errorText } from '../../contracts/errors.ts';

const BRIDGE = fileURLToPath(new URL('./extension/bridge.ts', import.meta.url));
const BACKGROUND_BASH = fileURLToPath(new URL('./extension/background-bash.ts', import.meta.url));
const QUESTION = fileURLToPath(new URL('./extension/question.ts', import.meta.url));

interface PiSessionDependencies {
  executable: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
}

/// One conversation as a Pi session in RPC mode. The Host names the session, so a later process
/// resumes it with the same `--session-id`. Pi asks nothing by itself; in the `ask` mode the
/// bridge extension asks the Host before a tool changes anything, and the question extension
/// gives the model a tool to ask the user.
export class PiSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  model: string | null;
  #rpc: PiRpc;
  #emit: (event: AgentEvent) => void;
  #mapper: PiEventMapper;
  #log: Log;
  #running = false;
  /// What was sent into the running turn. One that comes as Pi's run ends stays in Pi's queue,
  /// taken only with the next message; it is taken back and sent again, the turn going on with it,
  /// so it is answered in the turn it joined.
  #steered: Promise<Record<string, unknown>>[] = [];
  /// Pi's run has settled and the turn is being ended.
  #ending = false;
  /// How many commands the bash extension has going on in the background.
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
    // Pi numbers messages per process: a resumed session needs its own prefix, or its items would
    // take the IDs of earlier ones.
    this.#mapper = new PiEventMapper(`${nativeId.slice(0, 8)}-${randomUUID().slice(0, 6)}`);
    rpc.on('event', record => this.#event(record));
    rpc.on('exit', code => this.#exited(code));
  }

  static async open(options: OpenSessionOptions, emit: (event: AgentEvent) => void, dependencies: PiSessionDependencies): Promise<PiSession> {
    const nativeId = options.nativeId ?? randomUUID();
    const args = ['--session-id', nativeId, '-e', BRIDGE, '-e', BACKGROUND_BASH, '-e', QUESTION];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--thinking', options.effort);
    if (options.instructions) args.push('--append-system-prompt', options.instructions);
    const rpc = await PiRpc.start({
      executable: dependencies.executable, args, cwd: options.cwd, log: dependencies.log,
      ...(dependencies.trace ? { trace: dependencies.trace } : {}),
      ...(dependencies.onProcess ? { onProcess: dependencies.onProcess } : {}),
      env: {
        ...(await dependencies.environment()),
        [CONVERSATION_VARIABLE]: options.conversationId,
        ORZEN_MCP_SERVERS: JSON.stringify(options.mcpServers),
        ORZEN_PI_ASK: options.permissionMode === 'ask' ? '1' : '0',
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
      const model = state?.model?.provider && state.model.provider !== 'unknown' ? `${state.model.provider}/${state.model.id}` : null;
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
    this.#steered = [];
    this.#userMessages ??= await this.#forkPoints().then(points => points?.length ?? null);
    this.#running = true;
    // Pi compacts through its own command; the turn ends when the compaction does.
    const command = parseCommand(input.text);
    if (command?.name === 'compact') {
      // Pi declines to compact a short session; that is an answer, not a failed turn.
      await this.#rpc.command('compact', command.rest ? { customInstructions: command.rest } : {}).catch(error => {
        this.#emit({
          type: 'item', nativeId: `pi-compact-${randomUUID()}`, kind: 'notice', status: 'completed',
          data: { text: `Pi 没有压缩：${errorText(error)}`, level: 'info' }
        });
      });
      this.#settled({ aborted: false });
      return;
    }
    // The bridge's command; sent alone, as what the Host adds before a message would hide it.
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
    // Pi may have just begun a run of its own, for a command that ended: this then follows it.
    const response = await this.#rpc.command('prompt', { ...await message(input), streamingBehavior: 'followUp' }).catch(error => {
      this.#running = false;
      throw error;
    });
    // An extension command handles the prompt without starting a run.
    if (response?.disposition === 'handled') this.#settled({ aborted: false });
  }

  async steer(input: AgentTurnInput): Promise<void> {
    const sent = message(input);
    this.#steered.push(sent);
    await this.#rpc.command('steer', await sent);
  }

  async interrupt(): Promise<void> {
    if (this.#running) await this.#rpc.command('abort');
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
    // The bridge took it as no usage; what was reported, for knowing which provider does it.
    if (record.type === 'message_end' && record.message?.[IMPLAUSIBLE_USAGE]) {
      this.#log('pi.usage.implausible', { model: `${record.message.provider}/${record.message.model}`, reported: record.message[IMPLAUSIBLE_USAGE] });
    }
    // Not for a message of the Host's: Pi began a run by itself, as when a background command ended.
    if (record.type === 'agent_start' && !this.#running) {
      this.#mapper.beginTurn();
      this.#running = true;
      this.#emit({ type: 'turnStarted' });
    }
    for (const event of this.#mapper.map(record)) {
      this.#emit(event);
      // A compaction within a turn leaves the session smaller now, not when the turn ends.
      if (compacted(event)) this.#reportContext();
    }
  }

  #settled(record: PiRecord): void {
    if (!this.#running || this.#ending) return;
    this.#ending = true;
    void this.#end(record);
  }

  /// Ends the turn once Pi's run has settled. What was sent into it and is still in Pi's queue, as
  /// a message that came while the run ended, is sent again first and the turn goes on with it.
  async #end(record: PiRecord): Promise<void> {
    const points = await this.#forkPoints();
    const left: Record<string, unknown>[] = [];
    try {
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
        await this.#rpc.command('prompt', { ...first, streamingBehavior: 'followUp' });
        for (const next of rest) await this.#rpc.command('steer', next);
        return;
      }
    } catch (error) {
      this.#log('pi.late.failed', { error: errorText(error) });
    }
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

  /// The bridge's approval dialog becomes a permission request, the question extension's input
  /// dialog the questions; other extensions' dialogs have nobody to answer them here. What an extension tells the user, as `/mcp` reports its servers
  /// in RPC mode, becomes a notice in the conversation, and its footer status the conversation's.
  #dialog(record: PiRecord): void {
    if (record.method === 'setStatus' && record.statusKey === BACKGROUND_STATUS) {
      const before = this.backgroundWork;
      this.#background = Number(record.statusText) || 0;
      if (this.backgroundWork !== before) this.#emit({ type: 'info', background: this.backgroundWork });
      return;
    }
    // A line for the footer of Pi's terminal; shown under the composer instead.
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
    for (const event of exitEvents('Pi', code, { running })) this.#emit(event);
  }
}

/// A prompt record: context first, files by path, images as image blocks.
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
