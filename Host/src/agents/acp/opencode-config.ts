import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NativeConfig, NativeServer } from '../../contracts/agents.ts';
import { HostError } from '../../contracts/errors.ts';
import { atLeast } from '../program.ts';
import { filled, ownFields, sharedSkillFolder, writeKept } from '../native-config.ts';

/// What the common form covers. The timeout is not among them: a server copied from an agent with
/// no such setting keeps the one it has.
const COMMON = ['type', 'command', 'environment', 'cwd', 'url', 'headers'];

/// OpenCode's own folder: `$XDG_CONFIG_HOME/opencode`.
export function openCodeFolder(environment: NodeJS.ProcessEnv): string {
  return join(environment.XDG_CONFIG_HOME || join(environment.HOME || homedir(), '.config'), 'opencode');
}

/// OpenCode's servers, in its global configuration's `mcp`, and its skill folders, as 1.19.3 reads
/// them: `skills/` in its own folder, and the shared one. Its own `opencode mcp add` asks its
/// questions in the terminal, so the file is written here.
export function openCodeNativeConfig(environment: () => Promise<NodeJS.ProcessEnv>, version: () => Promise<string | null> = async () => null): NativeConfig {
  const path = async () => configFile(await environment());
  const entries = async () => (read(await path()).mcp ?? {}) as Record<string, Record<string, any>>;
  const write = async (servers: Record<string, unknown>) => {
    const file = await path();
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (hasComments(text)) throw new Error(`OpenCode 的配置文件里有注释，OrZen 不改写它：${file}`);
    const whole = parseObject(stripTrailingCommas(text), file);
    writeKept(file, `${JSON.stringify({ ...whole, mcp: servers }, null, 2)}\n`);
  };
  return {
    servers: async () => Object.fromEntries(Object.entries(await entries()).map(([name, entry]) => [name, fromEntry(entry)])),
    setServer: async (name, server) => {
      const all = await entries();
      const old = all[name];
      // A server's `cwd` came in 1.4.11; 1.4.10 and before do not start with one in the file.
      const installed = server.cwd ? await version() : null;
      const without = installed !== null && !atLeast(installed, [1, 4, 11]);
      await write({ ...all, [name]: { ...ownFields(old, COMMON), ...toEntry(without ? { ...server, cwd: undefined } : server) } });
      if (without) throw new HostError('unsupported', `${name} 已写入，但没有带上工作目录：OpenCode ${installed} 不支持，更新到 1.4.11 或更新的版本后再同步一次`);
    },
    removeServer: async name => {
      const { [name]: removed, ...rest } = await entries();
      if (removed) await write(rest);
    },
    skillFolders: async () => {
      const values = await environment();
      return { own: join(openCodeFolder(values), 'skills'), shared: sharedSkillFolder(values) };
    },
    pluginSkills: async () => []
  };
}

/// The model its own config gives titles: the title agent's, else `small_model`; null when neither
/// is set and OpenCode picks one itself (1.19.3).
export async function openCodeTitleModel(environment: () => Promise<NodeJS.ProcessEnv>): Promise<string | null> {
  const config = read(configFile(await environment()));
  const model = config.agent?.title?.model ?? config.small_model;
  return typeof model === 'string' && model ? model : null;
}

/// Its global configuration: `opencode.jsonc` is the one it reads when both are there.
function configFile(environment: NodeJS.ProcessEnv): string {
  const jsonc = join(openCodeFolder(environment), 'opencode.jsonc');
  return existsSync(jsonc) ? jsonc : join(openCodeFolder(environment), 'opencode.json');
}

function fromEntry(entry: Record<string, any>): NativeServer {
  const [command, ...args] = Array.isArray(entry.command) ? entry.command as string[] : [];
  return filled({
    command, args, env: entry.environment, cwd: entry.cwd, url: entry.url, headers: entry.headers,
    toolTimeoutSeconds: typeof entry.timeout === 'number' ? entry.timeout / 1000 : undefined, disabled: entry.enabled === false || undefined
  }) as NativeServer;
}

/// Its remote servers take either transport.
function toEntry(server: NativeServer): Record<string, unknown> {
  const timeout = server.toolTimeoutSeconds === undefined ? undefined : server.toolTimeoutSeconds * 1000;
  if (server.url) return filled({ type: 'remote', url: server.url, headers: server.headers, timeout });
  if (!server.command) throw new Error('需要命令或地址');
  return filled({ type: 'local', command: [server.command, ...server.args ?? []], environment: server.env, cwd: server.cwd, timeout });
}

/// Its file, which may have comments and trailing commas.
function read(file: string): Record<string, any> {
  if (!existsSync(file)) return {};
  return parseObject(stripTrailingCommas(stripComments(readFileSync(file, 'utf8'))), file);
}

function parseObject(text: string, file: string): Record<string, any> {
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`OpenCode 的配置文件读不了：${file}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`OpenCode 的配置文件不是一个对象：${file}`);
  return parsed as Record<string, any>;
}

function hasComments(text: string): boolean {
  return stripComments(text) !== text;
}

/// Removes `//` and `/* */` comments outside JSON strings.
function stripComments(text: string): string {
  return text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string: string | undefined) => string ?? '');
}

/// Removes trailing commas before `}` or `]` outside JSON strings.
function stripTrailingCommas(text: string): string {
  return text.replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (match, string: string | undefined, close: string | undefined) => string ?? close ?? match);
}
