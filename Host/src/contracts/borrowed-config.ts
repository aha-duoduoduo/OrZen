import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { NativeConfig, NativeServer } from './agents.ts';
import { HostError } from './errors.ts';

export const BORROWED_AGENT_ID = 'borrowed';
export const BORROWED_AGENT_NAME = '借用的 Harness';
/// Prefix added to borrowed-harness MCP server names on the lender side so they never collide with
/// same-named servers in the lender's own harness configs (such as `ucu` on both machines).
export const BORROWED_MCP_PREFIX = 'borrowed_';

const FILE_NAME = 'borrowed-mcp.json';
const SKILLS_DIR_NAME = 'borrowed-skills';
const DESCRIPTION_LIMIT = 240;

export function borrowedMcpPath(dataDirectory: string): string {
  return join(dataDirectory, FILE_NAME);
}

export function borrowedSkillsPath(dataDirectory: string): string {
  return join(dataDirectory, SKILLS_DIR_NAME);
}

interface StoredFile {
  [key: string]: unknown;
  mcpServers?: Record<string, unknown>;
}

function readRawFile(file: string): { whole: StoredFile; servers: Record<string, unknown> } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { whole: {}, servers: {} };
    throw new HostError('invalid', '借用的 Harness 配置文件无法读取，请检查权限或文件状态');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HostError('invalid', '借用的 Harness 配置文件格式损坏，为避免覆盖原有配置已停止操作');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HostError('invalid', '借用的 Harness 配置文件格式不对');
  }
  const whole = parsed as StoredFile;
  if (whole.mcpServers !== undefined && (!whole.mcpServers || typeof whole.mcpServers !== 'object' || Array.isArray(whole.mcpServers))) {
    throw new HostError('invalid', '借用的 Harness 配置文件里的 mcpServers 格式不对');
  }
  return { whole, servers: { ...(whole.mcpServers ?? {}) } };
}

function isServerEntry(entry: unknown): entry is NativeServer {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const record = entry as NativeServer;
  return typeof record.command === 'string' || typeof record.url === 'string';
}

function writeStored(file: string, whole: StoredFile, servers: Record<string, unknown>): void {
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(4).toString('hex')}`;
  writeFileSync(temporary, `${JSON.stringify({ ...whole, mcpServers: servers }, null, 2)}\n`, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, file);
}

export async function readBorrowedServers(dataDirectory: string): Promise<Record<string, NativeServer>> {
  const { servers } = readRawFile(borrowedMcpPath(dataDirectory));
  return Object.fromEntries(
    Object.entries(servers)
      .filter(([, entry]) => isServerEntry(entry))
      .map(([name, entry]) => [name, { ...(entry as NativeServer) }])
  );
}

export async function setBorrowedServer(dataDirectory: string, name: string, server: NativeServer): Promise<void> {
  if (server.sse === true) {
    throw new HostError('unsupported', '借用的 Harness 不支持 SSE，请改用可流式传输的 HTTP 地址或命令');
  }
  const file = borrowedMcpPath(dataDirectory);
  const { whole, servers } = readRawFile(file);
  const existing = isServerEntry(servers[name]) ? servers[name] as NativeServer : null;
  const timeout = server.toolTimeoutSeconds === undefined && existing?.toolTimeoutSeconds !== undefined
    ? { toolTimeoutSeconds: existing.toolTimeoutSeconds }
    : {};
  servers[name] = { ...server, ...timeout };
  writeStored(file, whole, servers);
}

export async function removeBorrowedServer(dataDirectory: string, name: string): Promise<void> {
  const file = borrowedMcpPath(dataDirectory);
  const { whole, servers } = readRawFile(file);
  if (!(name in servers)) return;
  delete servers[name];
  writeStored(file, whole, servers);
}

/// Configuration for harnesses borrowed from other machines: both MCP servers and skills live in
/// this Host's own data folder, completely independent of local harnesses and `~/.agents/skills`.
export function borrowedNativeConfig(dataDirectory: string): NativeConfig {
  return {
    servers: () => readBorrowedServers(dataDirectory),
    setServer: (name, server) => setBorrowedServer(dataDirectory, name, server),
    removeServer: name => removeBorrowedServer(dataDirectory, name),
    skillFolders: async () => ({ own: borrowedSkillsPath(dataDirectory) }),
    pluginSkills: async () => []
  };
}

export interface BorrowedSkill {
  name: string;
  description: string;
  file: string;
}

/// Lists skills in `<dataDirectory>/borrowed-skills` by name and one-line description alone: the
/// borrowed agent reads a skill's SKILL.md through this machine's `machine` Read tool when needed.
export async function listBorrowedSkills(dataDirectory: string): Promise<BorrowedSkill[]> {
  const folder = borrowedSkillsPath(dataDirectory);
  const entries = await readdir(folder).catch(() => [] as string[]);
  const found = await Promise.all(entries.filter(name => !name.startsWith('.')).map(async name => {
    const dir = join(folder, name);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) return null;
    const file = join(dir, 'SKILL.md');
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) return null;
    const meta = frontMatter(text);
    const raw = (meta.description ?? '').replace(/\s+/g, ' ').trim();
    const description = raw.length > DESCRIPTION_LIMIT ? `${raw.slice(0, DESCRIPTION_LIMIT - 1)}…` : raw;
    return { name: meta.name?.trim() || name, description, file };
  }));
  return found.filter((entry): entry is BorrowedSkill => entry !== null).sort((a, b) => a.name.localeCompare(b.name));
}

function frontMatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  return Object.fromEntries(match[1]!.split(/\r?\n/).flatMap(line => {
    const separator = line.indexOf(':');
    return separator > 0 ? [[line.slice(0, separator).trim(), line.slice(separator + 1).trim().replace(/^["']|["']$/g, '')]] : [];
  }));
}
