import { createHash } from 'node:crypto';
import type { NativeServer } from '../../contracts/agents.ts';
import { HostError } from '../../contracts/errors.ts';
import { MCP_SERVER_NAME } from '../../contracts/extensions.ts';
import { stable } from '../shared/json.ts';

/// What makes two servers the same one, whichever agent's configuration they are in. A timeout is
/// not: agents have different defaults and it does not change what the server is.
const IDENTITY: (keyof NativeServer)[] = ['command', 'args', 'env', 'cwd', 'url', 'headers'];
const NAME = /^[A-Za-z0-9_-]+$/;

export function checkServerName(name: string): void {
  if (!NAME.test(name) || name === MCP_SERVER_NAME) throw new HostError('invalid', `服务名只能包含字母、数字、- 与 _，且不能是 ${MCP_SERVER_NAME}`);
}

export function serverHash(server: NativeServer): string {
  const identity = Object.fromEntries(IDENTITY.flatMap(key => {
    const value = server[key];
    const empty = value === undefined || value === null || (typeof value === 'object' && !Object.keys(value).length);
    return empty ? [] : [[key, value]];
  }));
  return createHash('sha256').update(stable(identity)).digest('hex').slice(0, 16);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/// A server with this machine's home folder written as `~`, as it travels and compares.
export function withTilde(server: NativeServer, home: string): NativeServer {
  const pattern = new RegExp(`(^|[=:,\\s])${escape(home)}(?=/|$)`, 'g');
  return mapText(server, text => text.replace(pattern, '$1~'));
}

/// A server as this machine's configuration holds it: agents do not all expand `~` themselves.
export function withoutTilde(server: NativeServer, home: string): NativeServer {
  return mapText(server, text => text.replace(/(^|[=:,\s])~(?=\/|$)/g, `$1${home}`));
}

function mapText(server: NativeServer, change: (text: string) => string): NativeServer {
  const record = (value?: Record<string, string>) => value && Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, change(entry)]));
  return {
    ...server,
    ...(server.command === undefined ? {} : { command: change(server.command) }),
    ...(server.args === undefined ? {} : { args: server.args.map(change) }),
    ...(server.cwd === undefined ? {} : { cwd: change(server.cwd) }),
    ...(server.env === undefined ? {} : { env: record(server.env)! })
  };
}

/// A server as an app sends it.
export function parseServer(value: unknown): NativeServer {
  const given = (value ?? {}) as Record<string, unknown>;
  const strings = (entry: unknown) => Object.fromEntries(Object.entries((entry ?? {}) as Record<string, unknown>).map(([key, text]) => [key, String(text)]));
  const timeout = typeof given.toolTimeoutSeconds === 'number' ? { toolTimeoutSeconds: given.toolTimeoutSeconds } : {};
  if (typeof given.url === 'string' && given.url) {
    return { url: given.url, ...(given.headers ? { headers: strings(given.headers) } : {}), ...(given.sse === true ? { sse: true } : {}), ...timeout };
  }
  if (typeof given.command === 'string' && given.command) {
    return {
      command: given.command, args: Array.isArray(given.args) ? given.args.map(String) : [],
      ...(given.env ? { env: strings(given.env) } : {}), ...(typeof given.cwd === 'string' && given.cwd ? { cwd: given.cwd } : {}), ...timeout
    };
  }
  throw new HostError('invalid', 'MCP 服务需要地址或命令');
}
