#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The demo Host's `claude`: Claude Code 2.1.318 as the Agent SDK drives it, stream-json on stdin
// and stdout, answering each message from the playbook. Its messages have the shapes recorded
// from the real one (test/fixtures/claude-turn.jsonl). DEMO_CLAUDE_SIGNED_OUT=1: installed but
// signed out, as fake-claude.ts is.
import { randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { applyFile, callHost, sleep, stream, turnFor, type HostServer, type Question, type Step, type ToolStep } from './playbook.ts';

const VERSION = '2.1.318';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = [
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Most capable for complex work', supportsEffort: true, supportedEffortLevels: EFFORTS, supportsAdaptiveThinking: true },
  { value: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For the longest, hardest tasks', supportsEffort: true, supportedEffortLevels: EFFORTS, supportsAdaptiveThinking: true },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Fast and capable for everyday tasks', supportsEffort: true, supportedEffortLevels: EFFORTS, supportsAdaptiveThinking: true },
  { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers', supportsEffort: false }
];
const DEFAULT_MODEL = 'claude-opus-5-5';
/// Dollars per million tokens: input, output, cache read, cache write.
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-opus-5-5': [5, 25, 0.5, 6.25], 'claude-fable-5-2': [15, 75, 1.5, 18.75],
  'claude-sonnet-5-5': [3, 15, 0.3, 3.75], 'claude-haiku-5-5': [1, 5, 0.1, 1.25]
};
const WINDOW = 1_000_000;
const ACCOUNT = { email: 'studio@example.com', organization: 'Kestrel Labs', subscriptionType: 'max', tokenSource: 'claude.ai', apiProvider: 'firstParty' };
const COMMANDS = [
  { name: 'compact', description: 'Clear conversation history but keep a summary in context', argumentHint: '<optional custom summarization instructions>', builtin: true },
  { name: 'review', description: 'Review a pull request', argumentHint: '', builtin: true },
  { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', argumentHint: '', builtin: true }
];
const TOOLS = ['Task', 'Bash', 'Glob', 'Grep', 'Read', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode'];
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
/// The plan's windows, as full as a busy week leaves them, resetting a while from now.
const fiveHourReset = Math.ceil(now() / HOUR) * HOUR + 2 * HOUR;
const weekReset = Math.ceil(now() / HOUR) * HOUR + 3 * 24 * HOUR;

const args = process.argv.slice(2);
const say = (message: object): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };

/// A flag's value, as the SDK writes it (`--model=x`) or a person would (`--model x`).
function flag(name: string): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
    if (arg === name) return args[index + 1] ?? null;
  }
  return null;
}

interface Run {
  stopped: boolean;
  /// Settles when the run is stopped, so a pause or a wait for an answer ends with it.
  halted: Promise<null>;
  stop: () => void;
  /// The can_use_tool request waiting for its answer.
  pending: string | null;
}

class Stopped extends Error {}

interface Totals { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; webSearchRequests: number; costUSD: number; contextWindow: number; maxOutputTokens: number }

async function serve(): Promise<void> {
  const session = flag('--resume') ?? flag('--session-id') ?? randomUUID();
  let model = flag('--model') ?? DEFAULT_MODEL;
  let effort = flag('--effort');
  let permissionMode = flag('--permission-mode') ?? 'default';
  const partial = args.includes('--include-partial-messages');
  const servers = hostServers(flag('--mcp-config'));
  /// Tokens the session holds: a new one's system prompt, tools and memory to start with.
  let context = 18_400;
  const totals: Record<string, Totals> = {};
  const answers = new Map<string, (response: Record<string, unknown> | null) => void>();
  const queue: { uuid: string; text: string }[] = [];
  let running: Run | null = null;
  let requests = 0;

  // The open API message, and what the turn has done so far.
  let message: { id: string; index: number } | null = null;
  let turn = { calls: 0, output: 0, tools: 0, searches: 0, text: '' };

  const base = () => ({ session_id: session, uuid: randomUUID() });
  const event = (body: object) => {
    if (partial) say({ type: 'stream_event', event: body, parent_tool_use_id: null, ...base(), ...(message ? { api_message_id: message.id } : {}) });
  };
  const usage = () => ({ input_tokens: 6, cache_creation_input_tokens: 1_800, cache_read_input_tokens: context, output_tokens: turn.output, service_tier: 'standard' });
  const check = (run: Run) => {
    if (run.stopped) throw new Stopped();
  };
  const pause = async (seconds: number, run: Run, kept = false) => {
    await Promise.race([sleep(seconds, kept), run.halted]);
    check(run);
  };

  function begin(): { id: string; index: number } {
    if (message) return message;
    message = { id: `msg_01${randomBytes(11).toString('hex')}`, index: 0 };
    turn.calls += 1;
    event({ type: 'message_start', message: { model, id: message.id, type: 'message', role: 'assistant', content: [], stop_reason: null, stop_sequence: null, usage: usage() } });
    return message;
  }

  function end(reason: 'tool_use' | 'end_turn'): void {
    if (!message) return;
    event({ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: usage() });
    event({ type: 'message_stop' });
    message = null;
  }

  /// One content block of the open message: streamed as it is written, then whole, as Claude Code
  /// hands each block on. A block cut short by a stop is handed on as far as it got.
  async function block(content: Record<string, unknown>, run: Run): Promise<void> {
    const current = begin();
    const index = current.index++;
    const type = content.type as string;
    const empty = type === 'text' ? { type, text: '' } : type === 'thinking' ? { type, thinking: '', signature: '' } : { ...content, input: {} };
    event({ type: 'content_block_start', index, content_block: empty });
    const full = String(type === 'text' ? content.text : type === 'thinking' ? content.thinking : '');
    let written = '';
    try {
      if (type === 'tool_use') event({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
      else await stream(full, piece => {
        check(run);
        written += piece;
        event({ type: 'content_block_delta', index, delta: type === 'text' ? { type: 'text_delta', text: piece } : { type: 'thinking_delta', thinking: piece } });
      });
    } finally {
      const block = type === 'text' ? { type, text: written } : type === 'thinking' ? { type, thinking: written, signature: '' } : content;
      turn.output += Math.ceil(written.length / 2) + (type === 'tool_use' ? 60 : 0);
      if (type === 'text') turn.text = written;
      say({ type: 'assistant', message: { model, id: current.id, type: 'message', role: 'assistant', content: [block], stop_reason: null, stop_sequence: null, usage: usage() }, parent_tool_use_id: null, ...base() });
      event({ type: 'content_block_stop', index });
    }
  }

  function result(id: string, content: unknown, failed = false, structured?: object): void {
    say({
      type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, ...(failed ? { is_error: true } : {}) }] },
      parent_tool_use_id: null, ...base(), timestamp: new Date().toISOString(), ...(structured ? { tool_use_result: structured } : {})
    });
  }

  /// Asks the SDK whether a tool may run (`canUseTool`): its answer, or null when the run stopped.
  async function permit(name: string, input: Record<string, unknown>, toolUseId: string, run: Run, extra: object = {}): Promise<Record<string, unknown> | null> {
    const id = `${++requests}-${randomUUID()}`;
    const answer = new Promise<Record<string, unknown> | null>(resolve => answers.set(id, resolve));
    run.pending = id;
    say({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: toolUseId, ...extra } });
    const value = await Promise.race([answer, run.halted]);
    run.pending = null;
    answers.delete(id);
    check(run);
    return value;
  }

  async function tool(step: ToolStep, run: Run, ask = false): Promise<boolean> {
    const id = toolId();
    const call = nativeTool(step);
    await block({ type: 'tool_use', id, name: call.name, input: call.input }, run);
    end('tool_use');
    turn.tools += 1;
    if (call.name === 'WebSearch') turn.searches += 1;
    if (ask) {
      const answer = await permit(call.name, call.input, id, run, { permission_suggestions: suggestions(call.name, call.input), ...(call.input.description ? { description: call.input.description } : {}) });
      if (answer?.behavior !== 'allow') {
        result(id, String(answer?.message ?? "The user doesn't want to proceed with this tool use."), true);
        return false;
      }
    }
    await pause(step.seconds ?? 0, run);
    const changed = applyFile(process.cwd(), step);
    const said = changed ? (changed.before ? `The file ${changed.path} has been updated successfully.` : `File created successfully at: ${changed.path}`) : '';
    result(id, step.output ?? said, step.failed === true, changed ? { filePath: changed.path, originalFile: changed.before || null, content: changed.after } : undefined);
    return true;
  }

  /// One step; false when it ends the turn (a refusal, or a question not answered).
  async function play(step: Step, run: Run): Promise<boolean> {
    if ('think' in step) await block({ type: 'thinking', thinking: step.think }, run);
    else if ('say' in step) await block({ type: 'text', text: step.say }, run);
    else if ('tool' in step) return tool(step.tool, run);
    else if ('permission' in step) return tool(step.permission, run, true);
    else if ('wait' in step) await pause(step.wait, run, true);
    else if ('ask' in step) {
      const id = toolId();
      const input = { questions: step.ask };
      await block({ type: 'tool_use', id, name: 'AskUserQuestion', input }, run);
      end('tool_use');
      const answer = await permit('AskUserQuestion', input, id, run);
      const given = (answer?.updatedInput as { answers?: Record<string, string> } | undefined)?.answers;
      if (answer?.behavior !== 'allow' || !given) {
        result(id, String(answer?.message ?? 'The user declined to answer.'), true);
        return false;
      }
      const pairs = Object.entries(given).map(([question, choice]) => `"${question}"="${choice}"`).join(', ');
      result(id, `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`, false, { questions: step.ask satisfies Question[], answers: given });
    } else if ('todo' in step) {
      const id = toolId();
      const todos = step.todo.map(entry => ({ content: entry.title, status: entry.status, activeForm: entry.title }));
      await block({ type: 'tool_use', id, name: 'TodoWrite', input: { todos } }, run);
      end('tool_use');
      result(id, 'Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable');
    } else if ('host' in step) {
      const id = toolId();
      const server = servers.find(candidate => candidate.name === 'orzen' && candidate.url) ?? servers.find(candidate => candidate.url);
      await block({ type: 'tool_use', id, name: `mcp__${server?.name ?? 'orzen'}__${step.host}`, input: step.args }, run);
      end('tool_use');
      const { text, ok } = await callHost(servers, step.host, step.args);
      check(run);
      result(id, [{ type: 'text', text }], !ok);
    }
    return true;
  }

  async function compact(run: Run): Promise<void> {
    say({ type: 'system', subtype: 'status', status: 'compacting', ...base() });
    await pause(2.5, run);
    say({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: context }, ...base() });
    say({ type: 'system', subtype: 'status', status: null, compact_result: 'success', ...base() });
    context = Math.round(context * 0.1) + 9_000;
  }

  async function answer(input: { uuid: string; text: string }, run: Run): Promise<void> {
    const started = Date.now();
    turn = { calls: 0, output: 0, tools: 0, searches: 0, text: '' };
    say({
      type: 'system', subtype: 'init', cwd: process.cwd(), tools: [...TOOLS, ...servers.map(server => `mcp__${server.name}`)],
      mcp_servers: servers.map(server => ({ name: server.name, status: 'connected' })), model, permissionMode,
      slash_commands: COMMANDS.map(command => command.name), apiKeySource: 'none', claude_code_version: VERSION,
      output_style: 'default', agents: [], skills: [], plugins: [], ...base()
    });
    for (const [type, utilization, resetsAt] of [['five_hour', 0.38, fiveHourReset], ['seven_day', 0.61, weekReset]] as const) {
      say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt, rateLimitType: type, utilization, isUsingOverage: false }, ...base() });
    }
    let stopped = false;
    const script = turnFor(input.text);
    try {
      if (/^\/compact\b/.test(input.text.trim())) await compact(run);
      else for (const step of script.steps) if (!await play(step, run)) break;
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
      stopped = true;
    }
    end('end_turn');
    if (!/^\/compact\b/.test(input.text.trim())) context = script.context ?? context + 600 + turn.output + 400 * turn.tools;
    const [inCost, outCost, readCost, writeCost] = PRICES[model] ?? PRICES[DEFAULT_MODEL]!;
    const spent = { input: 6 * turn.calls, output: turn.output, read: context * turn.calls, write: 1_800 * turn.calls };
    const cost = (spent.input * inCost + spent.output * outCost + spent.read * readCost + spent.write * writeCost) / 1_000_000;
    const total = totals[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: WINDOW, maxOutputTokens: 128_000 };
    total.inputTokens += spent.input;
    total.outputTokens += spent.output;
    total.cacheReadInputTokens += spent.read;
    total.cacheCreationInputTokens += spent.write;
    total.webSearchRequests += turn.searches;
    total.costUSD += cost;
    const duration = Date.now() - started;
    say({
      type: 'result', subtype: stopped ? 'error_during_execution' : 'success', is_error: stopped,
      ...(stopped ? { errors: [] } : { result: turn.text }), duration_ms: duration, duration_api_ms: Math.round(duration * 0.8),
      num_turns: Math.max(1, turn.calls), stop_reason: stopped ? null : 'end_turn',
      total_cost_usd: Object.values(totals).reduce((sum, entry) => sum + entry.costUSD, 0),
      usage: { input_tokens: spent.input, output_tokens: spent.output, cache_read_input_tokens: spent.read, cache_creation_input_tokens: spent.write },
      modelUsage: totals, permission_denials: [], terminal_reason: stopped ? 'aborted_streaming' : 'completed',
      user_message_uuids: [input.uuid], ...base()
    });
  }

  /// Messages are answered one after another: one that joins a running turn is answered when the
  /// turn's script is done, under the same Host turn (its result names the message it answered).
  async function work(): Promise<void> {
    if (running) return;
    while (queue.length) {
      const next = queue.shift()!;
      let wake: () => void = () => undefined;
      const run: Run = { stopped: false, pending: null, halted: new Promise<null>(resolve => { wake = () => resolve(null); }), stop: () => { run.stopped = true; wake(); } };
      running = run;
      try {
        await answer(next, run);
      } finally {
        running = null;
      }
    }
  }

  function interrupt(): void {
    queue.length = 0;
    const run = running as Run | null;
    if (!run) return;
    if (run.pending) say({ type: 'control_cancel_request', request_id: run.pending });
    run.stop();
  }

  function control(id: string, request: Record<string, unknown>): void {
    const reply = (response: object = {}) => say({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    switch (request.subtype) {
      case 'initialize':
        return reply({ commands: COMMANDS, agents: [], output_style: 'default', available_output_styles: ['default'], models: MODELS, account: ACCOUNT, claude_code_version: VERSION });
      case 'set_model':
        model = typeof request.model === 'string' && request.model !== 'default' ? request.model : DEFAULT_MODEL;
        return reply();
      case 'apply_flag_settings': {
        const level = (request.settings as { effortLevel?: string | null } | undefined)?.effortLevel;
        if (level !== undefined) effort = level;
        return reply();
      }
      case 'set_permission_mode':
        permissionMode = String(request.mode ?? 'default');
        return reply();
      case 'get_settings':
        return reply({ applied: { model, effort: effort ?? (MODELS.find(entry => entry.value === model)?.supportsEffort ? 'high' : null) } });
      case 'get_context_usage':
        return reply({
          categories: [{ id: 'messages', name: 'Messages', tokens: context, color: 'purple', kind: 'used' }, { id: 'free_space', name: 'Free space', tokens: WINDOW - context, color: 'gray', kind: 'free' }],
          totalTokens: context, maxTokens: WINDOW, rawMaxTokens: WINDOW, percentage: Math.round(context / WINDOW * 1000) / 10, gridRows: [],
          model, memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: true, autoCompactThreshold: WINDOW - 33_000
        });
      case 'get_usage':
        return reply({
          subscription_type: 'max', rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 38, resets_at: new Date(fiveHourReset * 1000).toISOString() },
            seven_day: { utilization: 61, resets_at: new Date(weekReset * 1000).toISOString() },
            model_scoped: [{ display_name: 'Fable', utilization: 24, resets_at: new Date(weekReset * 1000).toISOString() }]
          }
        });
      case 'mcp_status':
        return reply({ mcpServers: servers.map(server => ({ name: server.name, status: 'connected' })) });
      case 'interrupt':
        interrupt();
        return reply();
      default:
        return reply();
    }
  }

  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const incoming = JSON.parse(line) as { type: string; request_id?: string; request?: Record<string, unknown>; response?: { request_id?: string; subtype?: string; response?: Record<string, unknown> }; uuid?: string; message?: { content?: unknown } };
    if (incoming.type === 'control_request' && incoming.request_id && incoming.request) control(incoming.request_id, incoming.request);
    else if (incoming.type === 'control_response' && incoming.response?.request_id) {
      answers.get(incoming.response.request_id)?.(incoming.response.subtype === 'success' ? incoming.response.response ?? {} : null);
    } else if (incoming.type === 'user') {
      queue.push({ uuid: incoming.uuid ?? randomUUID(), text: textOf(incoming.message?.content) });
      void work();
    }
  }
  // The input closed: the Host is done with the session.
  process.exit(0);
}

function hostServers(config: string | null): HostServer[] {
  if (!config) return [];
  const parsed = JSON.parse(config) as { mcpServers?: Record<string, { url?: string; headers?: Record<string, string> }> };
  return Object.entries(parsed.mcpServers ?? {}).map(([name, server]) => ({ name, url: server.url, headers: server.headers }));
}

/// What the user typed: the Host puts its extensions' context first, as blocks of their own, and
/// the typed text last (agents/claude/session.ts); the context names other conversations, whose
/// words would match their turns.
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part: { type?: string }) => part?.type === 'text').at(-1)?.text ?? '';
}

function toolId(): string {
  return `toolu_01${randomBytes(11).toString('base64url').slice(0, 22)}`;
}

/// A playbook tool as Claude Code's own tool of that kind, paths made whole in the session's folder.
function nativeTool(step: ToolStep): { name: string; input: Record<string, unknown> } {
  const input = step.input;
  const path = (value: unknown) => {
    const given = String(value ?? '');
    return isAbsolute(given) ? given : join(process.cwd(), given);
  };
  switch (step.name) {
    case 'command':
      return { name: 'Bash', input: { command: input.command, ...(input.description ? { description: input.description } : {}) } };
    case 'read':
      return { name: 'Read', input: { file_path: path(input.path) } };
    case 'search': {
      const pattern = String(input.pattern ?? '');
      const glob = /[*?]/.test(pattern) && !/[\\()|^$+]/.test(pattern) && (pattern.startsWith('*') || pattern.includes('/'));
      return { name: glob ? 'Glob' : 'Grep', input: { pattern, ...(input.path ? { path: path(input.path) } : {}) } };
    }
    case 'edit': {
      const edits = (input.edits ?? []) as [string, string][];
      const file = path(input.path);
      if (edits.length === 1) return { name: 'Edit', input: { file_path: file, old_string: edits[0]![0], new_string: edits[0]![1] } };
      return { name: 'MultiEdit', input: { file_path: file, edits: edits.map(([old, replacement]) => ({ old_string: old, new_string: replacement })) } };
    }
    case 'write':
      return { name: 'Write', input: { file_path: path(input.path), content: input.content } };
    case 'web_search':
      return { name: 'WebSearch', input: { query: input.query } };
    case 'web_fetch':
      return { name: 'WebFetch', input: { url: input.url, ...(input.prompt ? { prompt: input.prompt } : {}) } };
    default:
      // `server__tool` names its server; a bare name is a tool of a server called "tools".
      return { name: step.name.startsWith('mcp__') ? step.name : `mcp__${step.name.includes('__') ? step.name : `tools__${step.name}`}`, input };
  }
}

/// The rule Claude Code offers to allow for the rest of the session: a command by its first words.
function suggestions(name: string, input: Record<string, unknown>): object[] {
  const rule = name === 'Bash' ? { toolName: name, ruleContent: `${String(input.command ?? '').split(/\s+/).slice(0, 2).join(' ')}:*` } : { toolName: name };
  return [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'localSettings' }];
}

if (process.env.DEMO_CLAUDE_SIGNED_OUT === '1') {
  await import('../fake-claude.ts');
} else if (args[0] === '--version') {
  process.stdout.write(`${VERSION} (Claude Code)\n`);
} else if (args[0] === 'auth' && args[1] === 'status') {
  const expires = new Date(Date.now() + 25 * 24 * HOUR * 1000).toISOString();
  process.stdout.write(`${JSON.stringify({
    loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: ACCOUNT.email,
    orgId: '00000000-0000-4000-8000-000000000001', orgName: ACCOUNT.organization, subscriptionType: 'max', loginExpiresAt: expires
  }, null, 2)}\n`);
} else if (args[0] === 'update') {
  process.stdout.write(`Claude Code is up to date (${VERSION})\n`);
} else {
  await serve();
}
