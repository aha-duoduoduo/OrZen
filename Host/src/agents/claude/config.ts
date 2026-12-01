import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { NativeConfig, NativeServer } from '../../contracts/agents.ts';
import { filled, ownFields } from '../native-config.ts';
import { claudeHome } from './session-files.ts';

const run = promisify(execFile);
const COMMON = ['type', 'command', 'args', 'env', 'url', 'headers'];
const COMMAND_TIMEOUT_MS = 30_000;

/// Claude Code's user-wide servers in `.claude.json`, and its skill folder. Claude Code rewrites that
/// file all the time while running, so changes go through its own `claude mcp` commands.
export function claudeNativeConfig(executable: () => Promise<string>, environment: () => Promise<NodeJS.ProcessEnv>): NativeConfig {
  const entries = async (): Promise<Record<string, Record<string, any>>> => {
    const values = await environment();
    const path = values.CLAUDE_CONFIG_DIR ? join(values.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).mcpServers ?? {} : {};
  };
  const claude = async (...args: string[]) => {
    try {
      await run(await executable(), ['mcp', ...args], { env: await environment(), timeout: COMMAND_TIMEOUT_MS });
    } catch (error) {
      throw new Error((error as { stderr?: string }).stderr?.trim() || (error as Error).message);
    }
  };
  return {
    servers: async () => Object.fromEntries(Object.entries(await entries()).map(([name, entry]) => [name, fromEntry(entry)])),
    setServer: async (name, server) => {
      const existing = (await entries())[name];
      if (existing) await claude('remove', '--scope', 'user', name);
      try {
        await claude('add-json', '--scope', 'user', name, JSON.stringify({ ...ownFields(existing, COMMON), ...toEntry(server) }));
      } catch (error) {
        // Refused, the server stays as it was.
        if (existing) await claude('add-json', '--scope', 'user', name, JSON.stringify(existing)).catch(() => undefined);
        throw error;
      }
    },
    removeServer: async name => {
      await claude('remove', '--scope', 'user', name);
    },
    skillFolders: async () => ({ own: join(claudeHome(await environment()), 'skills') }),
    pluginSkills: async () => pluginSkills(claudeHome(await environment()))
  };
}

function fromEntry(entry: Record<string, any>): NativeServer {
  return {
    command: entry.command, args: entry.args, env: entry.env, url: entry.url, headers: entry.headers,
    ...(entry.type === 'sse' ? { sse: true } : {})
  };
}

function toEntry(server: NativeServer): Record<string, unknown> {
  return server.url
    ? filled({ type: server.sse ? 'sse' : 'http', url: server.url, headers: server.headers })
    : filled({ type: 'stdio', command: server.command, args: server.args, env: server.env });
}

function pluginSkills(home: string): { folder: string; plugin: string }[] {
  const path = join(home, 'plugins', 'installed_plugins.json');
  if (!existsSync(path)) return [];
  const installed = (JSON.parse(readFileSync(path, 'utf8')).plugins ?? {}) as Record<string, { scope?: string; installPath?: string }[]>;
  return Object.entries(installed).flatMap(([id, installs]) => installs.filter(install => install.scope === 'user' && install.installPath).flatMap(install => {
    const skills = join(install.installPath!, 'skills');
    if (!existsSync(skills)) return [];
    return readdirSync(skills, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(join(skills, entry.name, 'SKILL.md')))
      .map(entry => ({ folder: join(skills, entry.name), plugin: id.split('@')[0]! }));
  }));
}
