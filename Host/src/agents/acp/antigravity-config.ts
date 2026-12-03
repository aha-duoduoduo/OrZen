import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { NativeConfig, NativeServer } from '../../contracts/agents.ts';
import { sharedSkillFolder } from '../native-config.ts';

const run = promisify(execFile);
const COMMAND_TIMEOUT_MS = 30_000;

/// Antigravity's machine-wide customizations, where its own guide puts them (1.5.19,
/// `agy-customizations`): servers in `mcp_config.json`, skills in `skills/`.
const folder = (environment: NodeJS.ProcessEnv) => join(environment.HOME || homedir(), '.gemini', 'config');

/// Antigravity's servers and skill folder. Servers change through its own `agy mcp`, which rewrites
/// the whole entry; the file is only read. It reads the shared `~/.agents/skills` too, wherever it
/// runs (1.5.19 listed them from a folder outside the home folder).
export function antigravityNativeConfig(command: string, environment: () => Promise<NodeJS.ProcessEnv>): NativeConfig {
  const entries = async (): Promise<Record<string, Record<string, any>>> => {
    const path = join(folder(await environment()), 'mcp_config.json');
    // Just installed (1.5.19), it leaves the file empty.
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    return text.trim() ? JSON.parse(text).mcpServers ?? {} : {};
  };
  const agy = async (...args: string[]) => {
    try {
      await run(command, ['mcp', ...args], { env: { ...await environment(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, timeout: COMMAND_TIMEOUT_MS });
    } catch (error) {
      const { stderr, stdout } = error as { stderr?: string; stdout?: string };
      throw new Error(stderr?.trim() || stdout?.trim() || (error as Error).message);
    }
  };
  return {
    servers: async () => Object.fromEntries(Object.entries(await entries()).map(([name, entry]) => [name, fromEntry(entry)])),
    setServer: async (name, server) => {
      if (server.sse) throw new Error('Antigravity 不支持 SSE 方式的 MCP');
      const disabled = (await entries())[name]?.disabled === true;
      await agy('add', ...addArguments(name, server));
      // Adding replaces the entry and turns it on; one turned off here stays off.
      if (disabled) await agy('disable', name);
    },
    removeServer: async name => {
      if ((await entries())[name]) await agy('remove', name);
    },
    skillFolders: async () => {
      const values = await environment();
      return { own: join(folder(values), 'skills'), shared: sharedSkillFolder(values) };
    },
    pluginSkills: async () => []
  };
}

function fromEntry(entry: Record<string, any>): NativeServer {
  return {
    command: entry.command, args: entry.args, env: entry.env, url: entry.url ?? entry.serverUrl, headers: entry.headers,
    ...(entry.disabled === true ? { disabled: true } : {})
  };
}

/// `agy mcp add [flags] <name> <commandOrUrl> [args...]`: flags before the name, and `--` before a
/// command so that arguments starting with `-` stay arguments.
export function addArguments(name: string, server: NativeServer): string[] {
  if (server.url) {
    const headers = Object.entries(server.headers ?? {}).flatMap(([key, value]) => ['--header', `${key}: ${value}`]);
    return [...headers, '--type', 'http', name, server.url];
  }
  if (!server.command) throw new Error('需要命令或地址');
  const env = Object.entries(server.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  return [...env, name, '--', server.command, ...(server.args ?? [])];
}
