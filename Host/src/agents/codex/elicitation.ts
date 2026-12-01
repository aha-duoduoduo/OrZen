import type { Question, RequestAnswer, RequestData } from '../../contracts/records.ts';

const DONE = '已完成';
const DECLINE = '拒绝';

type Schema = Record<string, any>;

/// A tool call of an MCP server, from its `item/started` notification.
export interface McpCall {
  itemId: string;
  server: string;
  tool: string;
  arguments: unknown;
}

/// Codex asking before it runs a tool of an MCP server, rather than the server asking for input.
export function isToolApproval(params: Record<string, any>): boolean {
  return params._meta?.codex_approval_kind === 'mcp_tool_call';
}

/// The approval as a permission like a command's, named as the call's step is (`server/tool`),
/// with what the tool was given. The request carries no tool name; the call it is about started
/// just before.
export function toolApproval(params: Record<string, any>, call: McpCall | undefined, threadId: string): RequestData {
  const server = String(params.serverName ?? 'MCP');
  const input = call?.arguments ?? params._meta?.tool_params ?? {};
  const persist = params._meta?.persist;
  return {
    request: 'permission', action: 'tool', tool: call ? `${server}/${call.tool}` : server, input,
    ...(argumentsLine(input) ? { description: argumentsLine(input) } : {}),
    canAllowForSession: Array.isArray(persist) && persist.includes('session'),
    ...(call ? { toolItemId: `${threadId}:${call.itemId}` } : {})
  };
}

/// Allowing for the session asks Codex to stop asking for this tool until the thread ends.
export function toolApprovalAnswer(answer: RequestAnswer): Record<string, unknown> {
  const decision = 'decision' in answer ? answer.decision : 'deny';
  if (decision === 'deny') return { action: 'decline', content: null, _meta: null };
  return { action: 'accept', content: {}, _meta: decision === 'allowForSession' ? { persist: 'session' } : null };
}

/// The call that started with these arguments, the latest one when several did.
export function callFor(params: Record<string, any>, calls: Iterable<McpCall>): McpCall | undefined {
  const server = String(params.serverName ?? '');
  const given = JSON.stringify(params._meta?.tool_params ?? null);
  const running = [...calls].filter(call => call.server === server);
  return running.findLast(call => JSON.stringify(call.arguments ?? null) === given) ?? running.at(-1);
}

/// What a tool was given on one line, as `key=value`.
function argumentsLine(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const line = Object.entries(input as Record<string, unknown>)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' ');
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/// An MCP server's request for input, as questions the user answers: one per form field, or for
/// a link to open, whether they finished there.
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

/// The answers as what the MCP server asked for. No answer at all, or "decline", declines.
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

/// The fixed choices of a field: yes and no, or its enum, with the labels the user sees.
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
