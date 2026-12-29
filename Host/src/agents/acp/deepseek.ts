import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { parse } from 'yaml';
import { REMOTE_TOOLS_SERVER, type AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools } from '../program.ts';
import { deepSeekLimits } from './deepseek-balance.ts';
import { deepSeekNativeConfig } from './deepseek-config.ts';
import { deleteFromDeepSeek } from './deepseek-delete.ts';
import { deepSeekHistory } from './deepseek-history.ts';
import { dshHome } from './deepseek-home.ts';
import { appendToDeepSeek, sessionStorage } from './deepseek-replay.ts';
import type { AcpFlavor } from './flavor.ts';
import type { AcpAgentConfig } from './session.ts';

const TOOL_KINDS: Record<string, 'execute' | 'read' | 'edit' | 'search' | 'fetch'> = {
  bash: 'execute', read: 'read', write: 'edit', edit: 'edit', multiedit: 'edit', apply_patch: 'edit',
  grep: 'search', glob: 'search', ls: 'search', web_fetch: 'fetch', fetch: 'fetch', web_search: 'fetch'
};

export const deepSeekFlavor: AcpFlavor = {
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: null },
  choosesModels: true,
  // 0.3.0-rc.4, 2026-12-28.
  stopEndsProcess: true,
  updates: () => classify,
  // Its protocol takes no instructions: a patch given as it starts (`--patch`) sets its system
  // prompt's `personaSuffix`, which goes after its own guidance. That text is a template whose
  // `{{name}}` must be one of its variables, so a brace pair is broken up.
  launchInstructions: {
    extension: '.yml',
    content: instructions => `- id: system-prompt\n  config:\n    personaSuffix: ${JSON.stringify(instructions.replaceAll('{{', '{ {'))}\n`,
    launch: file => ({ args: ['--patch', file] })
  },
  // Its tools, skills, subagents, code runner, rule files and MCP servers are plugins of the profile,
  // turned off by id in a patch of their own; its tools pass a gate (`tools/pre-execute`) where a
  // plugin of OrZen's asks before the `machine` tools that change something. Measured with
  // 0.3.0-rc.4 (2026-12-18): what remains are the web, goals, the checklist, MCP resources and the
  // given servers' tools; the folder's and the user's AGENTS.md are not read; and it asks for no
  // MCP tool by itself. A request names only the call's id.
  remote: {
    launch: async ({ folder, command, args, environment }) => {
      const tree = await promisify(execFile)(command, [...args, '--dump-config'], { cwd: folder, env: environment, timeout: 30_000 });
      const off = lentOff(tree.stdout);
      return {
        files: {
          [REMOTE_PATCH]: [...off.map(id => `- id: ${id}\n  disabled: true\n`), `- insert:\n    - id: orzen-remote-approval\n      name: ./${REMOTE_PLUGIN}\n`].join(''),
          [REMOTE_PLUGIN]: [
            `const ASKED = new Set(${JSON.stringify(['Bash', 'Write', 'Edit'].map(tool => `mcp__${REMOTE_TOOLS_SERVER}__${tool}`))});`,
            `export const name = 'orzen-remote-approval';`,
            `export const inject = ['tools'];`,
            `export function apply(ctx) {`,
            `  ctx.on('tools/pre-execute', async (exec, next) => ASKED.has(exec.name) ? { kind: 'ask', reason: 'It works on the machine that borrows this agent.' } : next());`,
            `}`, ''
          ].join('\n')
        },
        args: ['--patch', join(folder, REMOTE_PATCH)]
      };
    },
    edits: [null],
    readsRules: false
  }
};

const REMOTE_PATCH = '.orzen-remote.yml';
const REMOTE_PLUGIN = '.orzen-remote-approval.mjs';

const OFF = new Set([
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'skill-filesystem', 'tool-skill', 'upstream-skills',
  'tool-agent-team', 'tool-subagent', 'tool-subagent-control', 'tool-workflow', 'workflow-ptc', 'ptc-runtime-node',
  'agent-instructions', 'mcp-client'
].map(name => `@deepseek-ai/dsh-${name}`));

/// Those it must find to turn off, or it is not lent.
const REQUIRED = ['tool-bash', 'tool-fs'].map(name => `@deepseek-ai/dsh-${name}`);

/// The ids of the plugins turned off for another machine, from its composed profile
/// (`--dump-config`): those above, and any not DeepSeek's own, which the owner of this machine
/// added and may bring tools of their own.
export function lentOff(dump: string): string[] {
  const tree: unknown = parse(dump, { logLevel: 'error' });
  const plugins = (Array.isArray(tree) ? tree : []).filter((entry): entry is { id: string; name: string } =>
    typeof entry?.id === 'string' && typeof entry?.name === 'string');
  const missing = REQUIRED.filter(name => !plugins.some(plugin => plugin.name === name));
  if (missing.length) throw new Error(`认不出 DeepSeek 的 ${missing.join('、')}，不能借给别的主机`);
  return plugins.filter(plugin => OFF.has(plugin.name) || !plugin.name.startsWith('@deepseek-ai/')).map(plugin => plugin.id);
}

function classify(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== 'tool_call' || update.kind !== 'other') return update;
  const kind = TOOL_KINDS[(update.title ?? '').toLowerCase()];
  if (!kind) return update;
  const input = (update.rawInput ?? {}) as Record<string, unknown>;
  const path = input.file_path ?? input.path;
  return { ...update, kind, ...(typeof path === 'string' ? { locations: [{ path }] } : {}) };
}

export async function deepSeekAgent(environment: () => Promise<NodeJS.ProcessEnv>): Promise<AcpAgentConfig | null> {
  const command = await findProgram('dsh', ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin')], { environment });
  if (!command) return null;
  return {
    id: 'deepseek', name: 'DeepSeek', command, args: ['--profile', 'acp'], env: {},
    flavor: deepSeekFlavor,
    program: deepSeekProgram(command, environment),
    limits: async () => deepSeekLimits(await environment()),
    nativeConfig: deepSeekNativeConfig(environment),
    rulesFile: async () => join(dshHome(await environment()), 'AGENTS.md'),
    projectRules: ['AGENTS.md'],
    history: deepSeekHistory(environment, classify),
    deleteSession: async (nativeId, cwd) => deleteFromDeepSeek(dshHome(await environment()), nativeId, cwd),
    writeHistory: async ({ nativeId, cwd }, history) => {
      const values = await environment();
      sessionStorage((await promisify(execFile)(command, ['--profile', 'acp', '--dump-config'], { cwd, env: values, timeout: 30_000 })).stdout);
      return appendToDeepSeek(dshHome(values), nativeId, cwd, history);
    }
  };
}

function deepSeekProgram(command: string, environment: () => Promise<NodeJS.ProcessEnv>): AgentProgram {
  const tools = programTools({ environment });
  return {
    installable: false,
    version: () => tools.version(command),
    newest: () => tools.view('@deepseek-ai/dsh'),
    install: version => tools.run(tools.npm, ['install', '-g', `@deepseek-ai/dsh@${version}`])
  };
}
