import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';
import type { Question, RequestAnswer, RequestData } from '../../contracts/records.ts';
import { classifyTool, permissionAction } from '../tools.ts';

const DONE = '已完成';
const DECLINE = '拒绝';

type Schema = Record<string, any>;

export interface McpCall {
  /// The thread that runs it: the session's, or one of its subagents'.
  threadId: string;
  itemId: string;
  server: string;
  tool: string;
  arguments: unknown;
}

/// Codex asking before it runs a tool of an MCP server, rather than the server asking for input.
export function isToolApproval(params: Record<string, any>): boolean {
  return params._meta?.codex_approval_kind === 'mcp_tool_call';
}

export function toolApproval(params: Record<string, any>, call: McpCall | undefined): RequestData {
  const server = String(params.serverName ?? 'MCP');
  const input = call?.arguments ?? params._meta?.tool_params ?? {};
  const persist = params._meta?.persist;
  // The tools of another machine a borrowed session works with ask as the command or change they are.
  const action = server === REMOTE_TOOLS_SERVER && call ? permissionAction(classifyTool(call.tool, input).kind) : 'tool';
  return {
    request: 'permission', action, tool: call ? `${server}/${call.tool}` : server, input,
    ...(argumentsLine(input) ? { description: argumentsLine(input) } : {}),
    canAllowForSession: Array.isArray(persist) && persist.includes('session'),
    ...(call ? { toolItemId: `${call.threadId}:${call.itemId}` } : {})
  };
}

export function toolApprovalAnswer(answer: RequestAnswer): Record<string, unknown> {
  const decision = 'decision' in answer ? answer.decision : 'deny';
  if (decision === 'deny') return { action: 'decline', content: null, _meta: null };
  return { action: 'accept', content: {}, _meta: decision === 'allowForSession' ? { persist: 'session' } : null };
}

/// The running call a request to approve a tool is for: of the thread that asks, to that server,
/// with those arguments. None when no call is exactly that one: another call's would decide for it.
export function callFor(params: Record<string, any>, calls: Iterable<McpCall>): McpCall | undefined {
  const server = String(params.serverName ?? '');
  const given = canonical(params._meta?.tool_params ?? null);
  return [...calls].findLast(call => call.threadId === params.threadId && call.server === server && canonical(call.arguments ?? null) === given);
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item);
}

function argumentsLine(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const line = Object.entries(input as Record<string, unknown>)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' ');
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

export function elicitationQuestions(params: Record<string, any>): Question[] {
  const server = String(params.serverName ?? 'MCP');
  if (params.mode === 'url') {
    return [{
      id: 'url', header: server, question: `${String(params.message ?? '')}\n${String(params.url ?? '')}`.trim(),
      options: [{ label: DONE, description: '已在浏览器中完成' }, { label: DECLINE, description: '' }], multiSelect: false
    }];
  }
  const properties = Object.entries((params.requestedSchema?.properties ?? {}) as Record<string, Schema>);
  if (!properties.length) {
    return [{ id: 'confirm', header: server, question: String(params.message ?? ''), options: [{ label: DONE, description: '' }, { label: DECLINE, description: '' }], multiSelect: false }];
  }
  return properties.map(([name, schema]) => ({
    id: name,
    header: String(schema.title ?? name),
    question: [params.message, schema.description].filter(Boolean).join('\n'),
    options: choices(schema).map(choice => ({ label: choice.label, description: '' })),
    multiSelect: schema.type === 'array'
  }));
}

export function elicitationAnswer(params: Record<string, any>, answer: RequestAnswer): Record<string, unknown> {
  const declined = { action: 'decline', content: null, _meta: null };
  const answers = 'answers' in answer ? answer.answers : {};
  if (!Object.values(answers).some(values => values.length)) return declined;
  if (params.mode === 'url' || !Object.keys(params.requestedSchema?.properties ?? {}).length) {
    const reply = Object.values(answers)[0]?.[0];
    return reply === DECLINE ? declined : { action: 'accept', content: {}, _meta: null };
  }
  const content: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries((params.requestedSchema.properties ?? {}) as Record<string, Schema>)) {
    const values = answers[name] ?? [];
    if (!values.length) continue;
    const options = choices(schema);
    const value = (text: string) => options.find(choice => choice.label === text)?.value ?? text;
    if (schema.type === 'array') content[name] = values.map(value);
    else if (schema.type === 'boolean') content[name] = value(values[0]!) === true;
    else if (schema.type === 'number' || schema.type === 'integer') content[name] = Number(values[0]);
    else content[name] = value(values[0]!);
  }
  return { action: 'accept', content, _meta: null };
}

function choices(schema: Schema): { label: string; value: unknown }[] {
  if (schema.type === 'boolean') return [{ label: '是', value: true }, { label: '否', value: false }];
  const items = schema.type === 'array' ? schema.items ?? {} : schema;
  if (Array.isArray(items.oneOf)) return items.oneOf.map((option: Schema) => ({ label: String(option.title ?? option.const), value: option.const }));
  if (Array.isArray(items.anyOf)) return items.anyOf.map((option: Schema) => ({ label: String(option.title ?? option.const), value: option.const }));
  if (Array.isArray(items.enum)) {
    return items.enum.map((value: unknown, index: number) => ({ label: String(items.enumNames?.[index] ?? value), value }));
  }
  return [];
}
