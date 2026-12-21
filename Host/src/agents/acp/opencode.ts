import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { REMOTE_TOOLS_SERVER, type AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools } from '../program.ts';
import { rulesFile } from '../rules-file.ts';
import { openCodeFolder, openCodeNativeConfig, openCodeTitleModel } from './opencode-config.ts';
import { openCodeLimits } from './opencode-usage.ts';
import { appendToOpenCode } from './opencode-replay.ts';
import type { AcpFlavor } from './flavor.ts';
import type { AcpAgentConfig } from './session.ts';

export const openCodeFlavor: AcpFlavor = {
  modes: {
    build: { name: '直接动手', description: '按 OpenCode 自己的权限设置修改文件、运行命令', lent: '直接修改文件、运行命令' },
    plan: { name: '先出计划', description: '只读和计划，不修改文件' }
  },
  askingMode: 'plan',
  // With its own config's `small_model`, or the title agent's model (1.19.3).
  namesSessions: 'list',
  choosesModels: true,
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: 'build' },
  launchInstructions: {
    extension: '.md',
    content: instructions => instructions,
    launch: (file, env) => ({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...given(env), instructions: [file] }) } })
  },
  exited,
  // Its config, given as it starts, denies every tool but those named: a tool denied so is not
  // offered to the model at all. Measured with 2.6.4 (2026-12-18): MCP tools are reached only from
  // its `execute` (Code Mode), by permissions named `<server>_<tool>`; its rules are read in order,
  // the last that fits deciding, and the user's own config's for a mode (`agent.build.permission`)
  // come after the top-level ones, so each mode gets them too. The lender's own MCP servers still
  // start unless explicitly disabled in `OPENCODE_CONFIG_CONTENT` (`enabled: false`), which `launch`
  // adds below; with project config off it reads no AGENTS.md or CLAUDE.md of the folder it runs in,
  // while keeping the user's own global instructions.
  // Its subagents run in the background, reporting after the turn: they are denied. When it asks,
  // the request names `execute` and its code, not the tool, so the permissions here decide.
  remote: {
    since: [2, 0, 0],
    launch: async ({ servers, environment }) => {
      // Code Mode only calls the servers given: with none, as for a title, it is off too.
      // Disable every MCP server from the lender's own OpenCode config so none starts during a
      // borrowed session, even when the borrower passes a server of the same name.
      const ownServers = await openCodeNativeConfig(async () => environment).servers().catch(() => ({}));
      const disabledMcp = Object.fromEntries(Object.entries(ownServers).map(([name, server]) => [
        name,
        server.url
          ? { type: 'remote', url: server.url, enabled: false }
          : { type: 'local', command: [server.command ?? 'true', ...(server.args ?? [])], enabled: false }
      ]));
      const permission = {
        '*': 'deny', question: 'allow', webfetch: 'allow', websearch: 'allow', ...(servers.length ? { execute: 'allow', search: 'allow' } : {}),
        ...Object.fromEntries(servers.map(server => [`${server}_*`, 'allow']))
      };
      const planning = { ...permission, [`${REMOTE_TOOLS_SERVER}_Write`]: 'deny', [`${REMOTE_TOOLS_SERVER}_Edit`]: 'deny', [`${REMOTE_TOOLS_SERVER}_Bash`]: 'ask' };
      return {
        env: {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...(Object.keys(disabledMcp).length ? { mcp: disabledMcp } : {}),
            permission, agent: { build: { permission }, plan: { permission: planning } }
          })
        }
      };
    },
    edits: [],
    readsRules: true
  }
};

function given(env: Record<string, string>): Record<string, unknown> {
  return env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown> : {};
}

const TYPES: Record<string, string> = { string: '文字', number: '数字', boolean: 'true 或 false', array: '列表', object: '一组设置' };

/// What ended it, as 1.3.2, 1.19.6 and 2.5.1 say it (2026-12-13).
function exited(said: string[]): string | null {
  const broken = find(said, /Config file at (.+) is not valid JSON/);
  if (broken) {
    const at = find(said, /^\w+ at line (\d+), column (\d+)$/);
    return `配置文件 ${shortFile(broken[1]!)} 的格式不对${at ? `，在第 ${at[1]} 行第 ${at[2]} 列附近` : ''}`;
  }
  const invalid = find(said, /Configuration is invalid at (.+)$/);
  if (invalid) {
    const wrong = said.filter(line => line.startsWith('↳ ')).slice(0, 2).map(line => wrongField(line.slice(2).trim()));
    return [`配置文件 ${shortFile(invalid[1]!)} 写错了`, ...wrong].join('，');
  }
  // A database a newer one made: an older one makes its tables again, and cannot.
  if (find(said, /Failed to run the query .CREATE TABLE/)) return '更新的 OpenCode 用过它的数据，这一份打不开，请更新或卸载旧的那份';
  const server = find(said, /server exited unexpectedly \(code (\d+)\)/);
  if (server) return `它的后台服务自己退出了（退出码 ${server[1]}），请检查 OpenCode 的插件`;
  return null;
}

function shortFile(path: string): string {
  return path.length > 60 ? `…/${path.split('/').slice(-2).join('/')}` : path;
}

function find(said: string[], pattern: RegExp): RegExpExecArray | null {
  for (const line of said) {
    const found = pattern.exec(line);
    if (found) return found;
  }
  return null;
}

/// One wrong field: "Expected string | undefined model" (1.19.6, its value taken out), "Invalid
/// input: expected string, received number model" (1.3.2).
function wrongField(line: string): string {
  const type = /^Expected (\w+)(?: \| undefined)? (\S+)$/.exec(line) ?? /^Invalid input: expected (\w+), received \w+ (\S+)$/.exec(line);
  if (type && TYPES[type[1]!]) return `${type[2]} 应该是${TYPES[type[1]!]}`;
  const unknown = /^Unrecognized key: "(.+?)"/.exec(line);
  if (unknown) return `不认识 ${unknown[1]} 这一项`;
  const missing = /^Missing key (\S+)$/.exec(line);
  if (missing) return `缺少 ${missing[1]}`;
  const other = /^Invalid input (\S+)$/.exec(line);
  return other ? `${other[1]} 写得不对` : line;
}

export async function openCodeAgent(environment: () => Promise<NodeJS.ProcessEnv>): Promise<AcpAgentConfig | null> {
  const command = await findProgram('opencode', [join(homedir(), '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'], { environment });
  if (!command) return null;
  const program = openCodeProgram(command, environment);
  const run = async (args: string[]) => (await promisify(execFile)(command, args, {
    env: { ...(await environment()), OPENCODE_DISABLE_AUTOUPDATE: 'true' }, timeout: 60_000, maxBuffer: 256 * 1024 * 1024
  })).stdout;
  return {
    id: 'opencode', name: 'OpenCode', command, args: ['acp'],
    env: { OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    flavor: openCodeFlavor,
    program,
    limits: async () => openCodeLimits(await environment()),
    nativeConfig: openCodeNativeConfig(environment, program.version),
    titleModel: () => openCodeTitleModel(environment),
    rulesFile: async () => {
      const values = await environment();
      return rulesFile(openCodeFolder(values), ['AGENTS.md']);
    },
    projectRules: ['AGENTS.md', 'CLAUDE.md'],
    deleteSession: async sessionId => {
      await run(['session', 'delete', sessionId]);
    },
    writeHistory: ({ nativeId, cwd, model }, history) => appendToOpenCode(run, nativeId, cwd, model, history)
  };
}

/// Brought up to date by its own `opencode upgrade`, to the version npm has. OpenCode 2 is another
/// npm package (checked 2026-12-07): asking the first one's would downgrade it.
function openCodeProgram(command: string, environment: () => Promise<NodeJS.ProcessEnv>): AgentProgram {
  const tools = programTools({ environment });
  return {
    installable: false,
    version: () => tools.version(command),
    newest: async () => {
      const major = Number((await tools.version(command))?.split('.')[0] ?? 0);
      return tools.view(major >= 2 ? '@opencode/cli' : 'opencode-ai');
    },
    install: version => tools.run(command, ['upgrade', version])
  };
}
