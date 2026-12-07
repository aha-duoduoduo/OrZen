#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The demo Host's stand-in for Pi (`pi --mode rpc`, with the Host's extensions loaded): it answers
// each prompt from the playbook (playbook.ts) in Pi's RPC events, asks questions and permissions
// through the dialogs the Host's extensions use (orzen:question, orzen:permission) and calls the
// Host's tools through ORZEN_MCP_SERVERS as the bridge does. It never calls a model or reads the
// user's own configuration.
import { basename } from 'node:path';
import { applyFile, callHost, sleep, stream, turnFor, type HostServer, type Question, type Step, type ToolStep } from './playbook.ts';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.8.0\n');
  process.exit(0);
}

/// A title for a conversation from the Host's request for one, or a message.
function titleFor(prompt: string): string {
  const message = prompt.includes('User message:\n') ? prompt.split('User message:\n').at(-1)! : prompt;
  return message.trim().split('\n')[0]!.slice(0, 20) || '新对话';
}

// Print mode (`-p`) is the Host's single answer, such as a title.
if (args.includes('-p')) {
  process.stdout.write(`${titleFor(args.at(-1) ?? '')}\n`);
  process.exit(0);
}

const WINDOW = 256_000;
const MODELS = [
  { provider: 'moonshot', id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', reasoning: true, contextWindow: WINDOW, maxTokens: 32_768 },
  { provider: 'zai', id: 'glm-5.3', name: 'GLM-5.3', reasoning: true, contextWindow: WINDOW, maxTokens: 32_768,
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } }
];

const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const sessionId = option('--session-id') ?? 'demo';
const asked = option('--model')?.split('/');
let model = MODELS.find(entry => asked && entry.provider === asked[0] && entry.id === asked.slice(1).join('/')) ?? MODELS[0]!;
let thinking = option('--thinking') ?? 'medium';
const servers = JSON.parse(process.env.ORZEN_MCP_SERVERS ?? '[]') as HostServer[];
const cwd = process.cwd();

const write = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const dialogs = new Map<string, (answer: Record<string, any>) => void>();
const userEntries: string[] = [];
/// Messages steered into the running turn, played after its own steps.
const steering: string[] = [];
let running = false;
let aborted = false;
let contextTokens = 0;
let ids = 0;
/// Ends the pause the run is in, when it is aborted.
let wake: (() => void) | null = null;

/// A pause an abort ends: a wait of an hour or more is a turn left running until it is stopped.
function pause(seconds: number, kept = false): Promise<void> {
  if (aborted) return Promise.resolve();
  return Promise.race([sleep(seconds, kept), new Promise<void>(resolve => { wake = resolve; })]).finally(() => { wake = null; });
}

/// The assistant message being written: its blocks so far, streamed as they come.
let blocks: Record<string, unknown>[] | null = null;
let said = 0;

function start(): Record<string, unknown>[] {
  if (!blocks) {
    blocks = [];
    write({ type: 'message_start', message: { role: 'assistant', content: [], provider: model.provider, model: model.id } });
  }
  return blocks;
}

function end(stopReason: 'toolUse' | 'stop', usage?: Record<string, unknown>): void {
  if (!blocks) return;
  write({ type: 'message_end', message: { role: 'assistant', provider: model.provider, model: model.id, stopReason, content: blocks, ...(usage ? { usage } : {}) } });
  blocks = null;
}

async function speak(words: string, kind: 'text' | 'thinking'): Promise<void> {
  const content = start();
  const index = content.length;
  const block: Record<string, unknown> = kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' };
  content.push(block);
  await stream(words, delta => {
    if (aborted) return;
    block[kind] = String(block[kind]) + delta;
    write({ type: 'message_update', assistantMessageEvent: { type: kind === 'text' ? 'text_delta' : 'thinking_delta', contentIndex: index, delta } });
  });
  if (kind === 'text') said += words.length;
}

/// A playbook tool as Pi's own tool, or an extension's.
function native(step: ToolStep): { name: string; args: Record<string, unknown> } {
  const input = step.input;
  switch (step.name) {
    case 'command': return { name: 'bash', args: { command: input.command } };
    case 'read': return { name: 'read', args: { path: input.path } };
    case 'search': return { name: 'grep', args: { pattern: input.pattern, path: input.path } };
    case 'write': return { name: 'write', args: { path: input.path, content: input.content } };
    case 'edit': {
      const edits = ((input.edits ?? []) as [string, string][]).map(([oldText, newText]) => ({ oldText, newText }));
      return { name: 'edit', args: edits.length === 1 ? { path: input.path, ...edits[0] } : { path: input.path, edits } };
    }
    case 'web_search': return { name: 'WebSearch', args: { query: input.query } };
    case 'web_fetch': return { name: 'WebFetch', args: { url: input.url } };
    default: return { name: step.name, args: input };
  }
}

async function tool(name: string, input: Record<string, unknown>, work: () => Promise<{ text: string; failed: boolean }>): Promise<void> {
  end('toolUse');
  const toolCallId = `call_${++ids}`;
  write({ type: 'tool_execution_start', toolCallId, toolName: name, args: input });
  const result = await work();
  write({ type: 'tool_execution_end', toolCallId, toolName: name, result: { content: [{ type: 'text', text: result.text }] }, isError: result.failed });
}

function run(step: ToolStep): Promise<void> {
  const { name, args: input } = native(step);
  return tool(name, input, async () => {
    await pause(step.seconds ?? 0.4);
    const changed = applyFile(cwd, step);
    return { text: step.output ?? (changed ? `Successfully wrote ${basename(changed.path)}` : ''), failed: Boolean(step.failed) };
  });
}

/// A dialog of the Host's extensions; what the Host answered, or null once the run is aborted.
function dialog(record: Record<string, unknown>): Promise<Record<string, any> | null> {
  const id = `dialog_${++ids}`;
  write({ type: 'extension_ui_request', id, ...record });
  return new Promise(resolve => dialogs.set(id, resolve)).then(answer => (aborted ? null : answer as Record<string, any>));
}

async function ask(questions: Question[]): Promise<boolean> {
  let answer: Record<string, any> | null = null;
  await tool('AskUserQuestion', { questions }, async () => {
    answer = await dialog({ method: 'input', title: 'orzen:question', placeholder: JSON.stringify(questions) });
    return { text: String(answer?.value ?? 'The user did not answer.'), failed: false };
  });
  return answer !== null;
}

/// One step; false when the turn ends with it.
async function play(step: Step): Promise<boolean> {
  if ('think' in step) await speak(step.think, 'thinking');
  else if ('say' in step) await speak(step.say, 'text');
  else if ('tool' in step) await run(step.tool);
  else if ('ask' in step) return ask(step.ask);
  else if ('permission' in step) {
    end('toolUse');
    const { name, args: input } = native(step.permission);
    const answer = await dialog({ method: 'confirm', title: 'orzen:permission', message: JSON.stringify({ tool: name, input }) });
    if (!answer?.confirmed) {
      if (answer) await tool(name, input, async () => ({ text: 'The user declined this call.', failed: true }));
      return false;
    }
    await run(step.permission);
  } else if ('host' in step) {
    const call = step.host;
    await tool(call, step.args, () => callHost(servers, call, step.args).then(
      result => ({ text: result.text, failed: !result.ok }), error => ({ text: String(error), failed: true })));
  } else if ('todo' in step) {
    // Pi keeps no list of its own; an extension's tool by Claude Code's name shows as one.
    const todos = step.todo.map(entry => ({ content: entry.title, status: entry.status }));
    await tool('TodoWrite', { todos }, async () => ({ text: 'Todos updated', failed: false }));
  } else if ('wait' in step) await pause(step.wait, true);
  return true;
}

async function turn(prompt: string): Promise<void> {
  running = true;
  aborted = false;
  said = 0;
  write({ type: 'agent_start' });
  let context = contextTokens;
  for (let next: string | undefined = prompt; next !== undefined && !aborted; next = steering.shift()) {
    if (next !== prompt) write({ type: 'queue_update', steering: [...steering], followUp: [] });
    const playing = turnFor(next);
    context = playing.context ?? context;
    for (const step of playing.steps) if (aborted || !await play(step)) break;
  }
  const output = Math.max(20, Math.round(said / 2));
  start();
  end('stop', { input: context || 12_000, output, cacheRead: Math.round(context * 0.8), cacheWrite: 0, reasoning: 0, totalTokens: (context || 12_000) + output, cost: { total: 0 } });
  contextTokens = context;
  running = false;
  write({ type: 'agent_settled', aborted });
}

let buffer = '';
process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
  buffer += chunk;
  for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
    const command = JSON.parse(buffer.slice(0, at)) as Record<string, any>;
    buffer = buffer.slice(at + 1);
    const respond = (data: unknown = null) => write({ id: command.id, type: 'response', command: command.type, success: true, data });
    switch (command.type) {
      case 'get_state':
        respond({ sessionId, model: { provider: model.provider, id: model.id }, thinkingLevel: thinking, isStreaming: running, messageCount: userEntries.length });
        break;
      case 'get_available_models': respond({ models: MODELS }); break;
      case 'get_commands': respond({ commands: [] }); break;
      case 'get_session_stats': respond({ contextUsage: { tokens: contextTokens, contextWindow: WINDOW } }); break;
      case 'get_fork_messages': respond({ messages: userEntries.map(entryId => ({ entryId, text: '' })) }); break;
      case 'prompt':
        // An extension's command, such as the bridge's `/reload`: handled, with no run.
        if (String(command.message).startsWith('/')) { respond({ disposition: 'handled' }); break; }
        userEntries.push(`entry-${userEntries.length}`);
        if (running) {
          steering.push(String(command.message));
          respond({ disposition: 'queued' });
          break;
        }
        respond({ disposition: 'started' });
        void turn(String(command.message));
        break;
      case 'steer':
        userEntries.push(`entry-${userEntries.length}`);
        steering.push(String(command.message));
        respond({ disposition: 'queued' });
        write({ type: 'queue_update', steering: [...steering], followUp: [] });
        break;
      case 'clear_queue': respond({ steering: steering.splice(0), followUp: [] }); break;
      case 'abort':
        aborted = true;
        wake?.();
        for (const [, resolve] of dialogs) resolve({ cancelled: true });
        dialogs.clear();
        respond();
        break;
      case 'set_model': {
        const chosen = MODELS.find(entry => entry.id === command.modelId && (!command.provider || entry.provider === command.provider));
        if (!chosen) { write({ id: command.id, type: 'response', command: command.type, success: false, error: `Model not found: ${command.modelId}` }); break; }
        model = chosen;
        respond({ provider: model.provider, id: model.id });
        break;
      }
      case 'set_thinking_level': thinking = String(command.level); respond(); break;
      case 'compact': respond({ summary: '', tokensBefore: contextTokens }); break;
      case 'extension_ui_response': {
        const resolve = dialogs.get(command.id);
        dialogs.delete(command.id);
        resolve?.(command);
        break;
      }
      default: write({ id: command.id, type: 'response', command: command.type, success: false, error: `${command.type} is not available here` });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
