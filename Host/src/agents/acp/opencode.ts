import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools } from '../program.ts';
import { rulesFile } from '../rules-file.ts';
import { openCodeFolder, openCodeNativeConfig, openCodeTitleModel } from './opencode-config.ts';
import { openCodeLimits } from './opencode-usage.ts';
import type { AcpFlavor } from './flavor.ts';
import type { AcpAgentConfig } from './session.ts';

/// OpenCode through its own ACP server (`opencode acp`), the way it offers itself to editors. Its
/// sessions are listed, read back and resumed through the protocol, so its history imports and an
/// imported conversation goes on in the same session.
export const openCodeFlavor: AcpFlavor = {
  modes: {
    build: { name: '直接动手', description: '按 OpenCode 自己的权限设置修改文件、运行命令' },
    plan: { name: '先出计划', description: '只读和计划，不修改文件' }
  },
  askingMode: 'plan',
  // With its own config's `small_model`, or the title agent's model (1.19.3).
  namesSessions: 'list',
  choosesModels: true,
  // Its build mode asks only what its own settings say to ask; as for Antigravity, OrZen's mode
  // that asks nothing allows those requests as they come.
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: 'build' },
  // Its protocol takes no instructions: its own config's `instructions` names files it adds to
  // the system prompt, and a config given in OPENCODE_CONFIG_CONTENT is merged over the user's.
  launchInstructions: {
    extension: '.md',
    content: instructions => instructions,
    launch: file => ({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [file] }) } })
  },
  exited
};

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

/// A long path's end, so that what is wrong in the file still fits after it.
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

/// OpenCode as an ACP agent when `opencode` is installed on this machine; null when it is not.
export async function openCodeAgent(environment: () => Promise<NodeJS.ProcessEnv>): Promise<AcpAgentConfig | null> {
  const command = await findProgram('opencode', [join(homedir(), '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'], { environment });
  if (!command) return null;
  const program = openCodeProgram(command, environment);
  return {
    id: 'opencode', name: 'OpenCode', command, args: ['acp'],
    // OrZen updates it by hand, as the other agents.
    env: { OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    flavor: openCodeFlavor,
    program,
    // Its Go subscription's limits, with the key it signed in with.
    limits: async () => openCodeLimits(await environment()),
    nativeConfig: openCodeNativeConfig(environment, program.version),
    titleModel: () => openCodeTitleModel(environment),
    // Its user-wide rules, in its own folder (docs: opencode.ai/docs/rules).
    rulesFile: async () => {
      const values = await environment();
      return rulesFile(openCodeFolder(values), ['AGENTS.md']);
    },
    // Its protocol closes sessions but does not delete them; its own command does.
    deleteSession: async sessionId => {
      await promisify(execFile)(command, ['session', 'delete', sessionId], { env: { ...(await environment()), OPENCODE_DISABLE_AUTOUPDATE: 'true' }, timeout: 30_000 });
    }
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
