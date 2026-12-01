import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { join, resolve } from 'node:path';
import type { AcpAgentConfig } from './agents/acp/session.ts';
import { identity } from './identity.ts';
import { LOOPBACK } from './server/devices.ts';

export interface Config {
  bindAddress: string;
  port: number;
  /// The owner's token: for pairing devices and managing them. Devices get their own.
  token: string;
  /// Addresses devices can reach this Host at, in the order to try; detected when empty.
  routes: string[];
  hostName: string;
  dataDirectory: string;
  chatRoot: string;
  defaultDirectory: string;
  claudePath: string | null;
  codexPath: string | null;
  piPath: string | null;
  acpAgents: AcpAgentConfig[];
  /// The only agents this Host offers, by id; empty for all. The UI tests' Host has the stand-in Pi alone.
  onlyAgents: string[];
  /// Write each agent's raw protocol traffic to the data directory's `traces/`.
  trace: boolean;
  /// Extensions this machine turns off, whatever the apps set.
  disabledExtensions: string[];
  parentPid: number | null;
  /// The machine, by name or Host id, whose Claude Code this one uses until one is chosen, when it
  /// is not signed in to its own.
  claudeMachine: string | null;
  /// The Host source folder `host.update` stages new versions from, such as the repository's `Host/`;
  /// null when the folder named has no Host source, as a server's left from its first install.
  updateSource: string | null;
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const bindAddress = environment.ORZEN_BIND_ADDRESS ?? '127.0.0.1';
  const token = environment.ORZEN_TOKEN?.trim() ?? '';
  if (!LOOPBACK.has(bindAddress) && !token) {
    throw new Error('监听非本机地址时必须设置 ORZEN_TOKEN');
  }
  const home = homedir();
  const dataDirectory = resolve(
    environment.ORZEN_DATA_DIR ?? defaultDataDirectory(home, environment)
  );
  return {
    bindAddress,
    port: Number.parseInt(environment.ORZEN_PORT ?? String(identity.port), 10),
    token,
    routes: (environment.ORZEN_ROUTES ?? '').split(',').map(route => route.trim()).filter(Boolean),
    hostName: environment.ORZEN_HOST_NAME?.trim() || hostname().replace(/\.local$/, ''),
    dataDirectory,
    chatRoot: resolve(environment.ORZEN_CHAT_ROOT ?? defaultChatRoot(home, dataDirectory)),
    defaultDirectory: resolve(environment.ORZEN_DEFAULT_CWD ?? home),
    claudePath: environment.ORZEN_CLAUDE_PATH?.trim() || null,
    codexPath: environment.ORZEN_CODEX_PATH?.trim() || null,
    piPath: environment.ORZEN_PI_PATH?.trim() || null,
    acpAgents: acpAgents(environment),
    onlyAgents: (environment.ORZEN_ONLY_AGENTS ?? '').split(',').map(name => name.trim()).filter(Boolean),
    trace: environment.ORZEN_TRACE === '1',
    disabledExtensions: (environment.ORZEN_DISABLED_EXTENSIONS ?? '').split(',').map(name => name.trim()).filter(Boolean),
    parentPid: environment.ORZEN_PARENT_PID ? Number.parseInt(environment.ORZEN_PARENT_PID, 10) : null,
    claudeMachine: environment.ORZEN_CLAUDE_MACHINE?.trim() || null,
    updateSource: hostSource(environment.ORZEN_UPDATE_SOURCE)
  };
}

function hostSource(folder: string | undefined): string | null {
  const path = folder?.trim() ? resolve(folder.trim()) : null;
  return path && existsSync(join(path, 'src', 'main.ts')) ? path : null;
}

function defaultDataDirectory(home: string, environment: NodeJS.ProcessEnv): string {
  if (platform() === 'darwin') return join(home, 'Library', 'Application Support', identity.hostFolder);
  return join(environment.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'orzen-host');
}

/// Chats without a project get folders where the user can find what the agent made.
function defaultChatRoot(home: string, dataDirectory: string): string {
  return platform() === 'darwin' ? join(home, 'Documents', 'OrZen Chats') : join(dataDirectory, 'chats');
}

/// A JSON array from the variable `name`, or from the file named by `name_FILE`, which keeps
/// secrets out of the process list.
function jsonList(environment: NodeJS.ProcessEnv, name: string): unknown[] {
  const file = environment[`${name}_FILE`];
  const raw = file ? readFileSync(file, 'utf8') : environment[name];
  if (!raw?.trim()) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${name} 必须是 JSON 数组`);
  return parsed;
}

/// `ORZEN_ACP_AGENTS`: `[{"id": "opencode", "name": "OpenCode", "command": "opencode", "args": ["acp"], "env": {}}]`.
function acpAgents(environment: NodeJS.ProcessEnv): AcpAgentConfig[] {
  return jsonList(environment, 'ORZEN_ACP_AGENTS').map(entry => {
    const agent = entry as Partial<AcpAgentConfig>;
    if (!agent.id || !agent.command) throw new Error('每个 ACP Agent 都需要 id 与 command');
    if (agent.id === 'claude-code') throw new Error('claude-code 已被内置的 Claude Code 使用');
    return {
      id: agent.id,
      name: agent.name || agent.id,
      command: agent.command,
      args: Array.isArray(agent.args) ? agent.args.map(String) : [],
      env: Object.fromEntries(Object.entries(agent.env ?? {}).map(([key, value]) => [key, String(value)]))
    };
  });
}
