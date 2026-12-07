#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The demo Host's Codex: answers `codex app-server` (JSON-RPC, one message a line on stdio) as
// 0.163.0 does, playing each turn from the playbook (playbook.ts). Threads live only as long as
// the process; one the Host resumes after a restart starts empty under its own ID.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, basename } from 'node:path';
import { createInterface } from 'node:readline';
import { applyFile, callHost, diff, sleep, stream, turnFor, untilIdle, type HostServer, type Question, type Step, type ToolStep } from './playbook.ts';

const VERSION = '0.163.0';
const WINDOW = 400_000;
const MODELS = [
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', isDefault: true },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', isDefault: false }
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

if (process.argv.includes('--version')) {
  process.stdout.write(`codex-cli ${VERSION}\n`);
  process.exit(0);
}

type Item = Record<string, unknown> & { id: string; type: string };
interface StoredTurn { id: string; items: Item[]; status: string; startedAt: number; completedAt: number | null }
interface Thread {
  id: string;
  cwd: string;
  model: string;
  effort: string | null;
  servers: HostServer[];
  ephemeral: boolean;
  preview: string;
  createdAt: number;
  updatedAt: number;
  turns: StoredTurn[];
  context: number;
  total: number;
  running: Run | null;
}
interface Run {
  thread: Thread;
  turn: StoredTurn;
  stopped: boolean;
  steered: string[];
  /// Wakes a pause or a request waiting when the turn is interrupted.
  wake: () => void;
  woken: Promise<void>;
}

const STOP = new Error('stopped');
const threads = new Map<string, Thread>();
/// Requests waiting for the Host's answer, with the thread they are for.
const answers = new Map<number, { threadId: string; settle: (result: unknown) => void }>();
let nextRequest = 0;
let nextItem = 0;

const write = (message: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method: string, params: Record<string, unknown>) => write({ method, params });
const now = () => Math.floor(Date.now() / 1000);
const itemId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}${(nextItem++).toString(16)}`;

function rateLimits(): Record<string, unknown> {
  return {
    limitId: 'codex', limitName: null, normalModelSlug: null,
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: now() + 2 * 3600 + 13 * 60 },
    secondary: { usedPercent: 27, windowDurationMins: 10_080, resetsAt: now() + 3 * 86_400 + 5 * 3600 },
    credits: null, individualLimit: null, spendControlReached: null, planType: 'pro', rateLimitReachedType: null
  };
}

function model(id: string, name: string, isDefault: boolean): Record<string, unknown> {
  return {
    id, model: id, upgrade: null, upgradeInfo: null, availabilityNux: null, displayName: name, description: `${name} for coding`,
    modelSpecialty: null, hidden: false, supportedReasoningEfforts: EFFORTS.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
    defaultReasoningEffort: 'high', inputModalities: ['text', 'image'], supportsPersonality: false, multiAgentVersion: null,
    additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null, isDefault
  };
}

/// The Host's MCP servers, from the `mcp_servers.<name>.url` overrides a thread is started with.
function serversOf(config: Record<string, unknown> | undefined): HostServer[] {
  const servers = new Map<string, HostServer>();
  for (const [key, value] of Object.entries(config ?? {})) {
    const match = /^mcp_servers\.(.+)\.(url|http_headers)$/.exec(key);
    if (!match) continue;
    const server = servers.get(match[1]!) ?? { name: match[1]! };
    if (match[2] === 'url') server.url = String(value);
    else server.headers = value as Record<string, string>;
    servers.set(server.name, server);
  }
  return [...servers.values()];
}

function threadObject(thread: Thread, withTurns = false): Record<string, unknown> {
  return {
    id: thread.id, sessionId: thread.id, forkedFromId: null, parentThreadId: null, preview: thread.preview, ephemeral: thread.ephemeral,
    modelProvider: 'openai', model: thread.model, reasoningEffort: thread.effort, createdAt: thread.createdAt, updatedAt: thread.updatedAt,
    recencyAt: thread.updatedAt, status: thread.running ? { type: 'active', activeFlags: [] } : { type: 'idle' }, path: null, cwd: thread.cwd,
    cliVersion: VERSION, originator: 'orzen-host', source: 'vscode', name: null, gitInfo: null, agentNickname: null, agentRole: null,
    turns: withTurns ? thread.turns.map(turn => turnObject(turn)) : []
  };
}

function turnObject(turn: StoredTurn, items = true): Record<string, unknown> {
  return {
    id: turn.id, rootTurnId: turn.id, items: items ? turn.items : [], itemsView: items ? 'full' : 'notLoaded', status: turn.status, error: null,
    startedAt: turn.startedAt, completedAt: turn.completedAt, durationMs: turn.completedAt ? (turn.completedAt - turn.startedAt) * 1000 : null
  };
}

function newThread(params: Record<string, any>, id: string = randomUUID()): Thread {
  const thread: Thread = {
    id, cwd: String(params.cwd ?? process.cwd()), model: String(params.model ?? MODELS[0]!.id), effort: params.effort ?? null,
    servers: serversOf(params.config), ephemeral: params.ephemeral === true, preview: '', createdAt: now(), updatedAt: now(),
    turns: [], context: 0, total: 0, running: null
  };
  threads.set(id, thread);
  return thread;
}

function opened(thread: Thread, params: Record<string, any>): Record<string, unknown> {
  return {
    thread: threadObject(thread), model: thread.model, modelProvider: 'openai', serviceTier: null, disabledPluginIds: [], cwd: thread.cwd,
    instructionSources: [], approvalPolicy: params.approvalPolicy ?? 'on-request', approvalsReviewer: 'user',
    sandbox: { type: params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, reasoningEffort: thread.effort
  };
}

/// What the user wrote: the last text part, after the context the Host puts first (a fork's history, a handover).
const textOf = (input: unknown) => String((Array.isArray(input) ? input : []).filter(part => part?.type === 'text').at(-1)?.text ?? '');

/// What the Host sends and Codex answers; null where the answer is an empty success.
async function answer(method: string, params: Record<string, any>): Promise<unknown> {
  switch (method) {
    case 'initialize':
      return { userAgent: `orzen-host/${VERSION} (Mac OS 26.2.0; arm64) vscode/1.0`, codexHome: join(homedir(), '.codex'), platformFamily: 'unix', platformOs: 'macos' };
    case 'account/read':
      return { account: { type: 'chatgpt', email: 'studio@example.com', planType: 'pro', workspaceName: null }, userId: 'user-demo', requiresOpenaiAuth: true };
    case 'model/list':
      return { data: MODELS.map(entry => model(entry.id, entry.name, entry.isDefault)), nextCursor: null };
    case 'config/read':
      return { config: { model_context_window: WINDOW, mcp_servers: {} }, origins: {}, layers: params.includeLayers ? [{ name: { type: 'user', file: join(homedir(), '.codex', 'config.toml') }, version: '1', config: { mcp_servers: {} } }] : null };
    case 'skills/list':
      return { data: (params.cwds ?? []).map((cwd: string) => ({ cwd, skills: [], errors: [] })) };
    case 'account/rateLimits/read':
      return { rateLimits: rateLimits(), rateLimitsByLimitId: { codex: rateLimits() }, rateLimitResetCredits: null };
    case 'thread/start': {
      const thread = newThread(params);
      setImmediate(() => notify('thread/started', { thread: threadObject(thread) }));
      return opened(thread, params);
    }
    case 'thread/resume': {
      const thread = threads.get(params.threadId) ?? newThread(params, String(params.threadId));
      thread.cwd = String(params.cwd ?? thread.cwd);
      if (params.config) thread.servers = serversOf(params.config);
      return opened(thread, params);
    }
    case 'thread/fork': {
      const source = threads.get(params.threadId);
      const thread = newThread({ ...params, model: source?.model });
      const until = source?.turns.findIndex(turn => turn.id === params.lastTurnId) ?? -1;
      thread.turns = (source?.turns ?? []).slice(0, until < 0 ? undefined : until + 1).map(turn => ({ ...turn, items: [...turn.items] }));
      thread.context = source?.context ?? 0;
      thread.preview = source?.preview ?? '';
      if (!params.config && source) thread.servers = source.servers;
      return opened(thread, params);
    }
    case 'thread/read': {
      const thread = threads.get(params.threadId);
      if (!thread) throw new Error(`no rollout found for thread id ${params.threadId}`);
      return { thread: threadObject(thread, params.includeTurns === true) };
    }
    case 'thread/list': {
      const listed = [...threads.values()].filter(thread => !thread.ephemeral && (!params.cwd || thread.cwd === params.cwd));
      return { data: listed.sort((a, b) => b.updatedAt - a.updatedAt).map(thread => threadObject(thread)), nextCursor: null, backwardsCursor: null };
    }
    case 'thread/delete':
      threads.delete(params.threadId);
      return {};
    case 'thread/unsubscribe':
      return { status: 'unsubscribed' };
    case 'turn/start':
    case 'review/start': {
      const thread = threads.get(params.threadId);
      if (!thread) throw new Error(`thread not found: ${params.threadId}`);
      if (thread.running) throw new Error('a turn is already running');
      if (params.model) thread.model = String(params.model);
      if (params.effort) thread.effort = String(params.effort);
      const prompt = method === 'turn/start' ? textOf(params.input) : `/review ${params.target?.instructions ?? ''}`.trim();
      const run = begin(thread, prompt);
      setImmediate(() => void play(run, turnFor(prompt).steps, turnFor(prompt).context));
      return { turn: turnObject(run.turn, false), ...(method === 'review/start' ? { reviewThreadId: thread.id } : {}) };
    }
    case 'turn/steer': {
      const run = threads.get(params.threadId)?.running;
      if (!run || run.stopped) throw new Error('no active turn to steer');
      const text = textOf(params.input);
      run.steered.push(text);
      run.turn.items.push(userMessage(text));
      return { turnId: run.turn.id };
    }
    case 'turn/interrupt': {
      const run = threads.get(params.threadId)?.running;
      if (run) {
        run.stopped = true;
        run.wake();
      }
      return {};
    }
    case 'thread/compact/start': {
      const thread = threads.get(params.threadId);
      if (!thread || thread.running) throw new Error('cannot compact now');
      setImmediate(() => void compact(begin(thread, null)));
      return {};
    }
    default:
      // config/value/write, thread/archive, thread/unarchive, thread/inject_items, thread/name/set…
      return {};
  }
}

function userMessage(text: string): Item {
  return { type: 'userMessage', id: itemId('user'), clientId: null, content: [{ type: 'text', text, text_elements: [] }] };
}

/// A turn starts: the thread is busy and the Host hears of it.
function begin(thread: Thread, prompt: string | null): Run {
  let wake = () => {};
  const woken = new Promise<void>(resolve => { wake = resolve; });
  const run: Run = { thread, turn: { id: randomUUID(), items: [], status: 'inProgress', startedAt: now(), completedAt: null }, stopped: false, steered: [], wake, woken };
  thread.running = run;
  thread.turns.push(run.turn);
  if (prompt !== null && !thread.preview) thread.preview = prompt.slice(0, 120);
  notify('thread/status/changed', { threadId: thread.id, status: { type: 'active', activeFlags: [] } });
  notify('turn/started', { threadId: thread.id, turn: turnObject(run.turn, false) });
  if (prompt !== null) {
    const item = userMessage(prompt);
    started(run, item);
    completed(run, item);
  }
  return run;
}

function started(run: Run, item: Item): void {
  notify('item/started', { item, threadId: run.thread.id, turnId: run.turn.id, startedAtMs: Date.now() });
}

function completed(run: Run, item: Item): void {
  if (item.type !== 'userMessage' || !run.turn.items.some(entry => entry.id === item.id)) run.turn.items.push(item);
  notify('item/completed', { item, threadId: run.thread.id, turnId: run.turn.id, completedAtMs: Date.now() });
}

/// A pause the interrupt cuts short.
async function pause(run: Run, seconds: number, kept = false): Promise<void> {
  await Promise.race([sleep(seconds, kept), run.woken]);
  if (run.stopped) throw STOP;
}

/// A request to the Host, answered by the user; null when the turn was interrupted first.
function ask(run: Run, method: string, params: Record<string, unknown>): Promise<Record<string, any> | null> {
  const id = nextRequest++;
  return new Promise(resolve => {
    answers.set(id, { threadId: run.thread.id, settle: result => resolve(result as Record<string, any>) });
    void run.woken.then(() => {
      if (!answers.delete(id)) return;
      notify('serverRequest/resolved', { threadId: run.thread.id, requestId: id });
      resolve(null);
    });
    write({ id, method, params: { threadId: run.thread.id, turnId: run.turn.id, ...params } });
  });
}

/// As Codex shows a shell command: single quotes, or double ones around text that has single quotes.
const quote = (text: string) => (text.includes("'") && !/["$`\\]/.test(text) ? `"${text}"` : `'${text.replaceAll("'", `'\\''`)}'`);
const pathOf = (run: Run, step: ToolStep) => {
  const path = String(step.input.path ?? '.');
  return isAbsolute(path) ? path : join(run.thread.cwd, path);
};

/// A command, read or search as the shell command Codex runs for it, with what Codex makes of it.
function shell(run: Run, step: ToolStep): { command: string; actions: Record<string, unknown>[] } {
  const path = String(step.input.path ?? '.');
  const inner = step.name === 'read' ? `sed -n '1,200p' ${path}`
    : step.name === 'search' ? `rg -n ${quote(String(step.input.pattern ?? ''))} ${path}`
    : String(step.input.command ?? '');
  const action = step.name === 'read' ? { type: 'read', command: inner, name: basename(path), path: pathOf(run, step) }
    : step.name === 'search' ? { type: 'search', command: inner, query: String(step.input.pattern ?? ''), path }
    : { type: 'unknown', command: inner };
  return { command: `/bin/zsh -lc ${quote(inner)}`, actions: [action] };
}

/// One tool step as Codex's item for it, asking first when `permission`; false when refused.
async function tool(run: Run, step: ToolStep, permission: boolean): Promise<boolean> {
  const id = itemId('call');
  const begun = Date.now();
  const seconds = step.seconds ?? 0.4;
  const decision = (answered: Record<string, any> | null) => {
    if (!answered) throw STOP;
    return answered.decision === 'accept' || answered.decision === 'acceptForSession' || answered.action === 'accept';
  };
  if (step.name === 'edit' || step.name === 'write') {
    const path = pathOf(run, step);
    const kind = existsSync(path) ? { type: 'update', move_path: null } : { type: 'add' };
    const item: Item = { type: 'fileChange', id, changes: [{ path, kind, diff: '' }], status: 'inProgress' };
    if (permission) {
      started(run, item);
      if (!decision(await ask(run, 'item/fileChange/requestApproval', { itemId: id, startedAtMs: Date.now(), reason: null, grantRoot: null }))) {
        completed(run, { ...item, status: 'declined' });
        return false;
      }
    }
    const change = applyFile(run.thread.cwd, step)!;
    const done: Item = { ...item, changes: [{ path, kind, diff: diff(path, change.before, change.after) }] };
    if (!permission) started(run, done);
    await pause(run, seconds);
    completed(run, { ...done, status: 'completed' });
    return true;
  }
  if (step.name === 'web_search' || step.name === 'web_fetch') {
    const query = String(step.input.query ?? step.input.url ?? '');
    const action = step.name === 'web_search' ? { type: 'search', query, queries: [query] } : { type: 'openPage', url: query };
    started(run, { type: 'webSearch', id, query: '', action: null });
    await pause(run, seconds);
    completed(run, { type: 'webSearch', id, query, action });
    return true;
  }
  if (['command', 'read', 'search'].includes(step.name)) {
    const { command, actions } = shell(run, step);
    const item: Item = {
      type: 'commandExecution', id, pluginId: null, scriptPath: null, command, cwd: run.thread.cwd, processId: null, source: 'agent',
      status: 'inProgress', commandActions: actions, aggregatedOutput: null, exitCode: null, durationMs: null
    };
    started(run, item);
    if (permission) {
      notify('thread/status/changed', { threadId: run.thread.id, status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
      const allowed = decision(await ask(run, 'item/commandExecution/requestApproval', {
        kind: 'command', itemId: id, startedAtMs: Date.now(), environmentId: 'local', reason: null, command, cwd: run.thread.cwd, commandActions: actions,
        proposedExecpolicyAmendment: null, availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel']
      }));
      notify('thread/status/changed', { threadId: run.thread.id, status: { type: 'active', activeFlags: [] } });
      if (!allowed) {
        completed(run, { ...item, status: 'declined' });
        return false;
      }
    }
    await pause(run, seconds);
    completed(run, {
      ...item, processId: String(40_000 + nextItem), status: step.failed ? 'failed' : 'completed', aggregatedOutput: step.output ?? '',
      exitCode: step.failed ? 1 : 0, durationMs: Date.now() - begun
    });
    return true;
  }
  // Any other tool is an MCP server's: `server/tool`, or a tool of a server named `tools`.
  const [server, name] = step.name.includes('/') ? step.name.split('/', 2) as [string, string] : ['tools', step.name];
  const item: Item = {
    type: 'mcpToolCall', id, server, environmentId: null, tool: name, status: 'inProgress', arguments: step.input, appContext: null,
    mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null
  };
  started(run, item);
  if (permission && !decision(await ask(run, 'mcpServer/elicitation/request', {
    serverName: server, mode: 'form', message: `Allow ${server} to run ${name}?`, requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_params: step.input }
  }))) {
    completed(run, { ...item, status: 'failed', error: { message: 'user rejected MCP tool call' } });
    return false;
  }
  await pause(run, seconds);
  completed(run, {
    ...item, durationMs: Date.now() - begun, status: step.failed ? 'failed' : 'completed',
    ...(step.failed ? { error: { message: step.output ?? 'failed' } } : { result: { content: [{ type: 'text', text: step.output ?? '' }], structuredContent: null, _meta: null } })
  });
  return true;
}

async function host(run: Run, name: string, args: Record<string, unknown>): Promise<void> {
  const server = run.thread.servers.find(entry => entry.name === 'orzen' && entry.url)?.name ?? run.thread.servers.find(entry => entry.url)?.name ?? 'orzen';
  const begun = Date.now();
  const item: Item = {
    type: 'mcpToolCall', id: itemId('call'), server, environmentId: null, tool: name, status: 'inProgress', arguments: args, appContext: null,
    mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null
  };
  started(run, item);
  const result = await callHost(run.thread.servers, name, args).catch((error: Error) => ({ text: error.message, ok: false }));
  completed(run, {
    ...item, status: result.ok ? 'completed' : 'failed', durationMs: Date.now() - begun,
    ...(result.ok ? { result: { content: [{ type: 'text', text: result.text }], structuredContent: null, _meta: null } } : { error: { message: result.text } })
  });
}

function questions(list: Question[]): Record<string, unknown>[] {
  return list.map((question, index) => ({
    id: `q${index + 1}`, header: question.header, question: question.question, isOther: true, isSecret: false,
    options: question.options.map(option => ({ label: option.label, description: option.description ?? '' }))
  }));
}

async function say(run: Run, text: string, final: boolean): Promise<void> {
  const item: Item = { type: 'agentMessage', id: itemId('msg'), text: '', phase: final ? 'final_answer' : 'commentary', memoryCitation: null, delivery: null, questions: null };
  started(run, item);
  let said = '';
  try {
    await stream(text, delta => {
      if (run.stopped) throw STOP;
      said += delta;
      notify('item/agentMessage/delta', { threadId: run.thread.id, turnId: run.turn.id, itemId: item.id, delta });
    });
  } finally {
    completed(run, { ...item, text: said });
  }
}

async function think(run: Run, text: string): Promise<void> {
  const item: Item = { type: 'reasoning', id: itemId('rs'), summary: [], content: [] };
  started(run, item);
  let said = '';
  try {
    await stream(text, delta => {
      if (run.stopped) throw STOP;
      said += delta;
      notify('item/reasoning/summaryTextDelta', { threadId: run.thread.id, turnId: run.turn.id, itemId: item.id, delta, summaryIndex: 0 });
    });
  } finally {
    completed(run, { ...item, summary: [said] });
  }
}

/// Codex's plan steps are camelCase where the playbook's are snake_case.
const PLAN_STATUS: Record<string, string> = { pending: 'pending', in_progress: 'inProgress', completed: 'completed' };

/// Plays a turn's steps, then those of each message sent into it, and ends it.
async function play(run: Run, steps: Step[], context: number | undefined): Promise<void> {
  let status = 'completed';
  try {
    let queue = steps;
    while (queue.length) {
      const last = queue.findLastIndex(step => 'say' in step);
      for (const [index, step] of queue.entries()) {
        if (run.stopped) throw STOP;
        if ('think' in step) await think(run, step.think);
        else if ('say' in step) await say(run, step.say, index === last && !run.steered.length);
        else if ('tool' in step) await tool(run, step.tool, false);
        else if ('permission' in step) {
          if (!(await tool(run, step.permission, true))) break;
        } else if ('ask' in step) {
          if (!(await ask(run, 'item/tool/requestUserInput', { itemId: itemId('call'), questions: questions(step.ask), isBlocking: true, autoResolutionMs: null }))) throw STOP;
        } else if ('host' in step) await host(run, step.host, step.args);
        else if ('todo' in step) {
          notify('turn/plan/updated', {
            threadId: run.thread.id, turnId: run.turn.id, explanation: null,
            plan: step.todo.map(entry => ({ step: entry.title, status: PLAN_STATUS[entry.status] ?? entry.status }))
          });
        } else if ('wait' in step) await pause(run, step.wait, true);
        else if ('idle' in step) await untilIdle(run.thread.servers, step.idle);
      }
      const next = run.steered.shift();
      queue = next === undefined ? [] : turnFor(next).steps;
      if (next !== undefined) context = turnFor(next).context ?? context;
    }
  } catch (error) {
    if (error !== STOP) throw error;
    status = 'interrupted';
  }
  finish(run, status, context ?? run.thread.context + 3_000 + Math.floor(steps.length * 900));
}

/// Compaction is a turn of its own whose one item is the compaction.
async function compact(run: Run): Promise<void> {
  const item: Item = { type: 'contextCompaction', id: itemId('compact') };
  started(run, item);
  await sleep(1.2);
  completed(run, item);
  finish(run, 'completed', Math.min(run.thread.context, 14_000));
}

function finish(run: Run, status: string, context: number): void {
  const { thread, turn } = run;
  const added = Math.max(0, context - thread.context);
  thread.context = context;
  thread.total += context;
  const last = { totalTokens: context, inputTokens: context - 600, cachedInputTokens: Math.max(0, context - 600 - added), cacheWriteInputTokens: 0, outputTokens: 600, reasoningOutputTokens: 240 };
  notify('thread/tokenUsage/updated', {
    threadId: thread.id, turnId: turn.id,
    tokenUsage: { total: { ...last, totalTokens: thread.total, inputTokens: thread.total - 600 }, last, modelContextWindow: WINDOW }
  });
  notify('account/rateLimits/updated', { rateLimits: rateLimits() });
  turn.status = status;
  turn.completedAt = now();
  thread.updatedAt = now();
  thread.running = null;
  notify('thread/status/changed', { threadId: thread.id, status: { type: 'idle' } });
  notify('turn/completed', { threadId: thread.id, turn: turnObject(turn) });
}

if (process.argv[2] === 'app-server') {
  createInterface({ input: process.stdin }).on('line', line => {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method && message.id !== undefined) {
      answer(message.method, message.params ?? {}).then(
        result => write({ id: message.id, result }),
        (error: Error) => write({ id: message.id, error: { code: -32600, message: error.message } })
      );
    } else if (message.id !== undefined && answers.has(message.id)) {
      const { threadId, settle } = answers.get(message.id)!;
      answers.delete(message.id);
      settle(message.result ?? null);
      notify('serverRequest/resolved', { threadId, requestId: message.id });
    }
  }).on('close', () => process.exit(0));
} else {
  process.stderr.write('usage: codex app-server | codex --version\n');
  process.exit(2);
}
