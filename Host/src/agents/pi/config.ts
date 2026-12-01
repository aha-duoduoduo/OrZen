import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { NativeConfig, NativeServer } from '../../contracts/agents.ts';
import { filled, ownFields, sharedSkillFolder } from '../native-config.ts';
import { agentDirectory } from './sessions.ts';

/// The timeout is not among them: a server copied from an agent with no such setting keeps the one it has.
const COMMON = ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers'];

/// Pi's `mcp.json` and its skill folders.
export function piNativeConfig(environment: () => Promise<NodeJS.ProcessEnv>): NativeConfig {
  const path = async () => join(agentDirectory(await environment()), 'mcp.json');
  return {
    servers: async () => Object.fromEntries(Object.entries(entries(await path())).map(([name, entry]) => [name, fromEntry(entry)])),
    setServer: async (name, server) => {
      if (server.sse) throw new Error('Pi 不支持 SSE 方式的 MCP');
      const file = await path();
      const all = entries(file);
      write(file, { ...all, [name]: { ...ownFields(all[name], COMMON), ...toEntry(server) } });
    },
    removeServer: async name => {
      const file = await path();
      const { [name]: _removed, ...rest } = entries(file);
      write(file, rest);
    },
    skillFolders: async () => {
      const values = await environment();
      return { own: join(agentDirectory(values), 'skills'), shared: sharedSkillFolder(values) };
    },
    pluginSkills: async () => []
  };
}

function fromEntry(entry: Record<string, any>): NativeServer {
  return {
    command: entry.command, args: entry.args, env: entry.env, cwd: entry.cwd, url: entry.url, headers: entry.headers,
    toolTimeoutSeconds: entry.timeout, disabled: entry.enabled === false
  };
}

function toEntry(server: NativeServer): Record<string, unknown> {
  return filled({
    command: server.command, args: server.args, env: server.env, cwd: server.cwd, url: server.url, headers: server.headers, timeout: server.toolTimeoutSeconds
  });
}

function whole(path: string): Record<string, any> {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, any> : {};
}

function entries(path: string): Record<string, Record<string, any>> {
  return (whole(path).mcpServers ?? {}) as Record<string, Record<string, any>>;
}

/// The servers changed, the rest of the file as it was. It may hold keys, so only its owner reads it.
function write(path: string, servers: Record<string, unknown>): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const temporary = `${path}.${randomBytes(4).toString('hex')}`;
  writeFileSync(temporary, `${JSON.stringify({ ...whole(path), mcpServers: servers }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}
