import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools } from '../program.ts';
import { deepSeekHistory } from './deepseek-history.ts';
import type { AcpFlavor } from './flavor.ts';
import type { AcpAgentConfig } from './session.ts';

/// What each of its tools does, by name: it reports them all as `other`.
const TOOL_KINDS: Record<string, 'execute' | 'read' | 'edit' | 'search' | 'fetch'> = {
  bash: 'execute', read: 'read', write: 'edit', edit: 'edit', multiedit: 'edit', apply_patch: 'edit',
  grep: 'search', glob: 'search', ls: 'search', web_fetch: 'fetch', fetch: 'fetch', web_search: 'fetch'
};

/// DeepSeek Harness (`dsh`), DeepSeek's own agent, through its ACP profile (`dsh --profile acp`).
/// It has no modes and asks only what its own policy says to ask; OrZen's mode that asks nothing
/// allows those requests. Its endpoint and key are in its own `$DSH_HOME/.env`, not here. Its
/// history is read from its own session files (`deepseek-history.ts`): its server offers no load.
export const deepSeekFlavor: AcpFlavor = {
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: null },
  updates: () => classify
};

function classify(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== 'tool_call' || update.kind !== 'other') return update;
  const kind = TOOL_KINDS[(update.title ?? '').toLowerCase()];
  if (!kind) return update;
  const input = (update.rawInput ?? {}) as Record<string, unknown>;
  const path = input.file_path ?? input.path;
  return { ...update, kind, ...(typeof path === 'string' ? { locations: [{ path }] } : {}) };
}

/// DeepSeek Harness as an ACP agent when `dsh` is installed on this machine; null when it is not.
export async function deepSeekAgent(environment: () => Promise<NodeJS.ProcessEnv>): Promise<AcpAgentConfig | null> {
  const command = await findProgram('dsh', ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin')], { environment });
  if (!command) return null;
  return {
    id: 'deepseek', name: 'DeepSeek', command, args: ['--profile', 'acp'], env: {},
    flavor: deepSeekFlavor,
    program: deepSeekProgram(command, environment),
    history: deepSeekHistory(environment, classify)
  };
}

/// Brought up to date from npm, where DeepSeek publishes it.
function deepSeekProgram(command: string, environment: () => Promise<NodeJS.ProcessEnv>): AgentProgram {
  const tools = programTools({ environment });
  return {
    installable: false,
    version: () => tools.version(command),
    newest: () => tools.view('@deepseek-ai/dsh'),
    install: version => tools.run(tools.npm, ['install', '-g', `@deepseek-ai/dsh@${version}`])
  };
}
