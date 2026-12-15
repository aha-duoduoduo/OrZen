#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The demo Host's stand-in for the ACP agents: Antigravity (`agy acp`), OpenCode (`opencode acp`)
// and DeepSeek Harness (`dsh --profile acp`), picked by DEMO_ACP=antigravity|opencode|deepseek.
// It answers each prompt from the playbook (playbook.ts) in the form the Host reads from that
// agent; it never calls a model or reads the user's own configuration.
import { basename, isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection, ndJsonStream, RequestError,
  type McpServer, type PromptResponse, type SessionConfigOption, type SessionModeState, type SessionUpdate, type ToolCallContent, type ToolKind
} from '@agentclientprotocol/sdk';
import { applyFile, callHost, sleep, stream, turnFor, type HostServer, type Question, type Step, type ToolStep } from './playbook.ts';

interface Identity {
  info: { name: string; version: string };
  models: { value: string; name: string }[];
  efforts: string[];
  modes: { id: string; name: string }[];
  /// The context window its models report.
  window: number;
  /// How the agent asks a question: Antigravity by a permission request with an `interaction_`
  /// ID, which the Host's flavor for it shows as a question; the others have no way the Host reads.
  asks: boolean;
  /// How it names a session: in an update as the turn runs, in its session list, or not at all.
  names: 'update' | 'list' | null;
}

const IDENTITIES: Record<string, Identity> = {
  antigravity: {
    info: { name: 'Antigravity ACP Server', version: '1.5.19' },
    models: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }],
    efforts: ['low', 'medium', 'high', 'xhigh'],
    modes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }],
    window: 1_048_576, asks: true, names: 'update'
  },
  opencode: {
    info: { name: 'OpenCode', version: '1.19.3' },
    models: [{ value: 'zai/glm-5.3', name: 'GLM-5.3' }, { value: 'moonshot/kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }],
    efforts: [],
    modes: [{ id: 'build', name: 'build' }, { id: 'plan', name: 'plan' }],
    window: 200_000, asks: false, names: 'list'
  },
  deepseek: {
    info: { name: 'DeepSeek Harness', version: '0.2.1' },
    models: [{ value: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }, { value: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
    efforts: ['off', 'low', 'high', 'max'],
    modes: [],
    window: 1_000_000, asks: false, names: null
  }
};

const who = process.env.DEMO_ACP ?? 'antigravity';
const identity = IDENTITIES[who];
if (!identity) throw new Error(`DEMO_ACP must be one of ${Object.keys(IDENTITIES).join(', ')}`);
// ORZEN_DEMO_MODELS=<n>: OpenCode and DeepSeek list n more, as a gateway to many providers does,
// for the page that chooses which ones OrZen offers.
const providers = ['openrouter', 'xapi', 'zai', 'moonshot', 'qwen', 'mistral', 'minimax', 'stepfun'];
const families = ['GLM', 'Kimi', 'Qwen', 'Mistral', 'MiniMax', 'Step'];
identity.models.push(...Array.from({ length: who === 'antigravity' ? 0 : Number(process.env.ORZEN_DEMO_MODELS ?? 0) }, (_, index) => {
  const provider = providers[index % providers.length]!;
  const name = `${families[index % families.length]} ${1 + Math.floor(index / families.length)}.0`;
  return { value: `${provider}/${name.toLowerCase().replace(' ', '-')}`, name };
}));

interface Session {
  id: string;
  cwd: string;
  servers: HostServer[];
  model: string;
  effort: string | null;
  mode: string | null;
  title: string | null;
  updatedAt: string;
  /// Prompts sent while a turn runs, taken into it; each answers when the turn's work is done.
  joined: string[];
  running: Promise<PromptResponse> | null;
  cancelled: boolean;
  /// Ends the pause the turn is in, when it is cancelled.
  wake: (() => void) | null;
}

const sessions = new Map<string, Session>();
let made = 0;
let calls = 0;

function open(id: string, cwd: string, servers: McpServer[]): Session {
  const session: Session = {
    id, cwd, servers: servers.flatMap(server => ('url' in server ? [{
      name: server.name, url: server.url, headers: Object.fromEntries(server.headers.map(header => [header.name, header.value]))
    }] : [])),
    model: identity!.models[0]!.value, effort: identity!.efforts.at(-2) ?? null, mode: identity!.modes[0]?.id ?? null,
    title: null, updatedAt: new Date().toISOString(), joined: [], running: null, cancelled: false, wake: null
  };
  sessions.set(id, session);
  return session;
}

/// A pause a cancel ends: a wait of an hour or more is a turn left running until it is stopped.
function pause(session: Session, seconds: number, kept = false): Promise<void> {
  if (session.cancelled) return Promise.resolve();
  return Promise.race([sleep(seconds, kept), new Promise<void>(resolve => { session.wake = resolve; })]).finally(() => { session.wake = null; });
}

function find(id: string): Session {
  const session = sessions.get(id);
  if (!session) throw RequestError.resourceNotFound(id);
  return session;
}

function configOptions(session: Session): SessionConfigOption[] {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.model, options: identity!.models },
    ...(session.effort ? [{
      id: 'thinking', name: 'Thinking', category: 'thought_level' as const, type: 'select' as const, currentValue: session.effort,
      options: identity!.efforts.map(value => ({ value, name: value }))
    }] : [])
  ];
}

function modes(session: Session): SessionModeState | undefined {
  return session.mode ? { currentModeId: session.mode, availableModes: identity!.modes } : undefined;
}

const KINDS: Record<string, ToolKind> = { command: 'execute', read: 'read', search: 'search', edit: 'edit', write: 'edit', web_search: 'fetch', web_fetch: 'fetch' };

/// What the agent titles a call, as its tools do.
function title(step: ToolStep): string {
  const input = step.input;
  switch (step.name) {
    case 'command': return String(input.command ?? '');
    case 'read': return who === 'antigravity' ? `File ${String(input.path ?? '')}` : `Read ${basename(String(input.path ?? ''))}`;
    case 'search': return `Search ${String(input.pattern ?? '')}`;
    case 'edit': case 'write': return `Edit ${basename(String(input.path ?? ''))}`;
    case 'web_search': return `Search the web: ${String(input.query ?? '')}`;
    case 'web_fetch': return `Fetch ${String(input.url ?? '')}`;
    default: return step.name;
  }
}

/// A title for a conversation from its first message, or from the Host's request for one.
function titleFor(prompt: string): string {
  const message = prompt.includes('User message:\n') ? prompt.split('User message:\n').at(-1)! : prompt;
  return message.trim().split('\n')[0]!.slice(0, 20) || '新对话';
}

const text = (words: string): ToolCallContent[] => (words ? [{ type: 'content', content: { type: 'text', text: words } }] : []);

new AgentSideConnection(client => {
  const send = (session: Session, update: SessionUpdate) => client.sessionUpdate({ sessionId: session.id, update });

  /// A tool call as it starts; the ID it runs under.
  async function begin(session: Session, step: ToolStep, status: 'pending' | 'in_progress'): Promise<string> {
    const id = `call_${++calls}`;
    const path = typeof step.input.path === 'string' ? step.input.path : null;
    const full = path && (isAbsolute(path) ? path : join(session.cwd, path));
    await send(session, {
      sessionUpdate: 'tool_call', toolCallId: id, title: title(step), kind: KINDS[step.name] ?? 'other', status,
      rawInput: step.name === 'command' || step.name === 'search' || step.name.startsWith('web_') ? step.input : { ...step.input, ...(full ? { path: full } : {}) },
      ...(full && step.name !== 'search' ? { locations: [{ path: full }] } : {})
    });
    return id;
  }

  async function finish(session: Session, id: string, step: ToolStep): Promise<void> {
    await pause(session, step.seconds ?? 0.4);
    const changed = applyFile(session.cwd, step);
    await send(session, {
      sessionUpdate: 'tool_call_update', toolCallId: id, status: step.failed ? 'failed' : 'completed',
      content: changed ? [{ type: 'diff', path: changed.path, oldText: changed.before || null, newText: changed.after }] : text(step.output ?? ''),
      ...(step.output ? { rawOutput: step.output } : {})
    });
  }

  async function say(session: Session, words: string, kind: 'agent_message_chunk' | 'agent_thought_chunk'): Promise<void> {
    await stream(words, async delta => {
      if (!session.cancelled) await send(session, { sessionUpdate: kind, content: { type: 'text', text: delta } });
    });
  }

  /// Each question as Antigravity asks one: a permission request whose options are the answers.
  async function ask(session: Session, questions: Question[]): Promise<boolean> {
    if (!identity!.asks) return true;
    for (const question of questions) {
      const answer = await client.requestPermission({
        sessionId: session.id,
        toolCall: { toolCallId: `interaction_${++calls}`, title: question.question },
        options: question.options.map((option, index) => ({ optionId: `opt-${index}`, name: option.label, kind: 'allow_once' }))
      });
      if (session.cancelled) return false;
      if (answer.outcome.outcome !== 'selected') break;
    }
    return true;
  }

  /// One step; false when the turn ends with it.
  async function play(session: Session, step: Step): Promise<boolean> {
    if ('think' in step) await say(session, step.think, 'agent_thought_chunk');
    else if ('say' in step) await say(session, step.say, 'agent_message_chunk');
    else if ('tool' in step) await finish(session, await begin(session, step.tool, 'in_progress'), step.tool);
    else if ('ask' in step) return ask(session, step.ask);
    else if ('permission' in step) {
      const id = await begin(session, step.permission, 'pending');
      const answer = await client.requestPermission({
        sessionId: session.id,
        toolCall: { toolCallId: id, title: title(step.permission), kind: KINDS[step.permission.name] ?? 'other', status: 'pending', rawInput: step.permission.input },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
        ]
      });
      const allowed = answer.outcome.outcome === 'selected' && answer.outcome.optionId.startsWith('allow');
      if (!allowed) {
        await send(session, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', content: text('The user rejected this call.') });
        return false;
      }
      await send(session, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress' });
      await finish(session, id, step.permission);
    } else if ('host' in step) {
      const id = `call_${++calls}`;
      await send(session, { sessionUpdate: 'tool_call', toolCallId: id, title: step.host, kind: 'other', status: 'in_progress', rawInput: step.args });
      const result = await callHost(session.servers, step.host, step.args).catch(error => ({ text: String(error), ok: false }));
      await send(session, { sessionUpdate: 'tool_call_update', toolCallId: id, status: result.ok ? 'completed' : 'failed', content: text(result.text), rawOutput: result.text });
    } else if ('todo' in step) {
      await send(session, {
        sessionUpdate: 'plan',
        entries: step.todo.map(entry => ({ content: entry.title, status: entry.status, priority: 'medium' }))
      });
    } else if ('wait' in step) await pause(session, step.wait, true);
    return true;
  }

  /// The prompt's turn, then each prompt sent into it.
  async function run(session: Session, prompt: string): Promise<PromptResponse> {
    let context = 0;
    let said = 0;
    for (let next: string | undefined = prompt; next !== undefined; next = session.joined.shift()) {
      const turn = turnFor(next);
      context = turn.context ?? context;
      for (const step of turn.steps) {
        if (session.cancelled) break;
        if ('say' in step) said += step.say.length;
        if (!await play(session, step)) break;
      }
      if (session.cancelled) break;
    }
    session.joined = [];
    session.updatedAt = new Date().toISOString();
    if (!session.title && identity!.names) {
      session.title = titleFor(prompt);
      if (identity!.names === 'update') await send(session, { sessionUpdate: 'session_info_update', title: session.title });
    }
    if (context) await send(session, { sessionUpdate: 'usage_update', used: context, size: identity!.window });
    if (session.cancelled) return { stopReason: 'cancelled' };
    const output = Math.max(20, Math.round(said / 2));
    return { stopReason: 'end_turn', usage: { inputTokens: context || 12_000, outputTokens: output, totalTokens: (context || 12_000) + output, cachedReadTokens: Math.round(context * 0.8) } };
  }

  return {
    initialize: async () => ({
      protocolVersion: 1,
      agentInfo: identity.info,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {}, close: {}, delete: {}, ...(identity.names === 'list' ? { list: {} } : {}) },
        ...(who === 'antigravity' ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {})
      },
      authMethods: []
    }),
    newSession: async params => {
      const session = open(`${who}-${process.pid}-${++made}`, params.cwd, params.mcpServers);
      return { sessionId: session.id, configOptions: configOptions(session), ...(modes(session) ? { modes: modes(session) } : {}) };
    },
    // A session of an earlier process goes on with no history: the Host already has it.
    resumeSession: async params => {
      const session = sessions.get(params.sessionId) ?? open(params.sessionId, params.cwd, params.mcpServers ?? []);
      return { configOptions: configOptions(session), ...(modes(session) ? { modes: modes(session) } : {}) };
    },
    loadSession: async params => {
      const session = sessions.get(params.sessionId) ?? open(params.sessionId, params.cwd, params.mcpServers);
      return { configOptions: configOptions(session), ...(modes(session) ? { modes: modes(session) } : {}) };
    },
    listSessions: async () => ({
      sessions: [...sessions.values()].filter(session => session.title).map(session => ({
        sessionId: session.id, cwd: session.cwd, title: session.title, updatedAt: session.updatedAt
      }))
    }),
    deleteSession: async params => { sessions.delete(params.sessionId); return {}; },
    closeSession: async () => ({}),
    setSessionMode: async params => {
      const session = find(params.sessionId);
      if (!identity.modes.some(mode => mode.id === params.modeId)) throw RequestError.invalidParams(undefined, `Unknown mode: ${params.modeId}`);
      session.mode = params.modeId;
      await send(session, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
      return {};
    },
    setSessionConfigOption: async params => {
      const session = find(params.sessionId);
      const value = String(params.value);
      if (params.configId === 'model') {
        if (!identity.models.some(model => model.value === value)) throw RequestError.invalidParams(undefined, `Unknown model ID: ${value}`);
        session.model = value;
      } else if (params.configId === 'thinking') {
        if (!identity.efforts.includes(value)) throw RequestError.invalidParams(undefined, `Unknown thinking level: ${value}`);
        session.effort = value;
      } else throw RequestError.invalidParams(undefined, `Unknown option: ${params.configId}`);
      return { configOptions: configOptions(session) };
    },
    authenticate: async () => ({}),
    cancel: async params => {
      const session = sessions.get(params.sessionId);
      if (!session?.running) return;
      session.cancelled = true;
      session.wake?.();
    },
    prompt: async params => {
      const session = find(params.sessionId);
      const words = params.prompt.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n');
      if (session.running) {
        session.joined.push(words);
        return session.running;
      }
      // The Host's own session for a single answer, such as a title, has none of its tools.
      if (!session.servers.length) {
        await send(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: titleFor(words) } });
        return { stopReason: 'end_turn' };
      }
      session.cancelled = false;
      session.running = run(session, words);
      try {
        return await session.running;
      } finally {
        session.running = null;
      }
    }
  };
}, ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
