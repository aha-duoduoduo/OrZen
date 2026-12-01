import type { IncomingMessage, ServerResponse } from 'node:http';
import { MCP_SERVER_NAME, type HostInfo, type Log } from '../contracts/extensions.ts';
import type { ExtensionHost } from '../core/extensions.ts';
import { errorText } from '../contracts/errors.ts';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/// Clients give up on a reply that sends nothing for a while: Claude Code after a minute, Pi and
/// Node's own fetch after five, while a delegated task is waited on for twenty.
const STILL_RUNNING_MS = 20_000;

export interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/// The tools part of MCP over Streamable HTTP: agents POST JSON-RPC and get JSON back, or for a
/// tool call an event stream that keeps saying the tool still runs. The path token tells which
/// conversation's agent is calling. There is no server-to-client stream of its own.
export class McpEndpoint {
  #extensions: ExtensionHost;
  #info: HostInfo;
  #log: Log;

  constructor({ extensions, info, log }: { extensions: ExtensionHost; info: HostInfo; log: Log }) {
    this.#extensions = extensions;
    this.#info = info;
    this.#log = log;
  }

  async handle(request: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
    const conversationId = this.#extensions.conversationForToken(token);
    if (!conversationId) return sendJson(response, 404, { error: '未知的会话' });
    await serveRpc(request, response, (message, signal) => this.#call(message, conversationId, signal));
  }

  async #call(message: RpcMessage, conversationId: string, signal: AbortSignal) {
    const respond = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
    const fail = (code: number, text: string) => ({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
    const params = message.params ?? {};
    switch (message.method) {
      case 'initialize': {
        const requested = String(params.protocolVersion ?? '');
        return respond({
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, title: 'OrZen', version: this.#info.version }
        });
      }
      case 'ping':
        return respond({});
      case 'tools/list':
        return respond({
          tools: [...this.#extensions.tools.values()].map(tool => ({
            name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
            ...(tool.alwaysLoad ? { _meta: { 'anthropic/alwaysLoad': true } } : {})
          }))
        });
      case 'tools/call': {
        const tool = this.#extensions.tools.get(String(params.name ?? ''));
        if (!tool) return fail(-32602, `没有 ${String(params.name)} 这个工具`);
        try {
          const result = await tool.call((params.arguments ?? {}) as Record<string, unknown>, { conversationId, signal });
          const { text, isError } = typeof result === 'string' ? { text: result, isError: false } : result;
          return respond({ content: [{ type: 'text', text }], isError: Boolean(isError) });
        } catch (error) {
          const text = errorText(error);
          this.#log('mcp.tool.failed', { tool: tool.name, conversationId, error: text });
          return respond({ content: [{ type: 'text', text }], isError: true });
        }
      }
      default:
        return fail(-32601, `不支持 ${message.method}`);
    }
  }
}

/// One POST of MCP over Streamable HTTP: each JSON-RPC request goes to `call`, and comes back as JSON
/// or, for a tool call, as an event stream that keeps saying the tool still runs.
export async function serveRpc(request: IncomingMessage, response: ServerResponse, call: (message: RpcMessage, signal: AbortSignal) => Promise<unknown>): Promise<void> {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request, MAX_BODY_BYTES));
  } catch {
    return sendJson(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: '无法解析' } });
  }
  const abort = new AbortController();
  response.on('close', () => { if (!response.writableFinished) abort.abort(); });
  const requests = ((Array.isArray(body) ? body : [body]) as RpcMessage[])
    .filter(message => message?.id !== undefined && message.id !== null && typeof message.method === 'string');
  if (!requests.length) {
    response.writeHead(202).end();
    return;
  }
  // A call that fails, the machine that answers it gone among others, answers as an error: the
  // stream begun already ended without a word, and the client waited on.
  const replies = Promise.all(requests.map(message => call(message, abort.signal)
    .catch(error => ({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: errorText(error) } }))));
  if (requests.some(message => message.method === 'tools/call') && String(request.headers.accept ?? '').includes('text/event-stream')) {
    return stream(response, replies, requests.flatMap(message => progressToken(message.params?._meta) ?? []));
  }
  sendJson(response, 200, Array.isArray(body) ? await replies : (await replies)[0]);
}

/// A request's body as text; throws once it is longer than `limit` bytes.
export async function readBody(request: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Error('请求太大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/// Replies as events: until the replies are ready, a progress notification every 20 seconds for
/// the clients that asked for progress, and an SSE comment for the others.
async function stream(response: ServerResponse, replies: Promise<unknown[]>, tokens: (string | number)[]): Promise<void> {
  const send = (message: unknown) => { if (!response.destroyed) response.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`); };
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const started = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    const message = seconds < 60 ? `已运行 ${seconds} 秒` : `已运行 ${Math.round(seconds / 60)} 分钟`;
    if (!tokens.length && !response.destroyed) response.write(': still running\n\n');
    for (const token of tokens) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: seconds, message } });
  }, STILL_RUNNING_MS);
  try {
    for (const message of await replies) send(message);
  } finally {
    clearInterval(timer);
    response.end();
  }
}

function progressToken(meta: unknown): string | number | null {
  const token = (meta as { progressToken?: unknown } | undefined)?.progressToken;
  return typeof token === 'string' || typeof token === 'number' ? token : null;
}

/// Answers with JSON, unless an answer has already started.
export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
