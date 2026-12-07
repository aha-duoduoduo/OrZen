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
    plan: { name: '先出计划', description: '只读和计划，不修改文件', changes: 'never' }
  },
  // With its own config's `small_model`, or the title agent's model (1.19.3).
  namesSessions: 'list',
  // Its build mode asks only what its own settings say to ask; as for Antigravity, OrZen's mode
  // that asks nothing allows those requests as they come.
  fullAccess: { mode: { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }, native: 'build' },
  // Its protocol takes no instructions: its own config's `instructions` names files it adds to
  // the system prompt, and a config given in OPENCODE_CONFIG_CONTENT is merged over the user's.
  launchInstructions: {
    extension: '.md',
    content: instructions => instructions,
    launch: file => ({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [file] }) } })
  }
};

/// OpenCode as an ACP agent when `opencode` is installed on this machine; null when it is not.
export async function openCodeAgent(environment: () => Promise<NodeJS.ProcessEnv>): Promise<AcpAgentConfig | null> {
  const command = await findProgram('opencode', [join(homedir(), '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'], { environment });
  if (!command) return null;
  return {
    id: 'opencode', name: 'OpenCode', command, args: ['acp'],
    // OrZen updates it by hand, as the other agents.
    env: { OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    flavor: openCodeFlavor,
    program: openCodeProgram(command, environment),
    // Its Go subscription's limits, with the key it signed in with.
    limits: async () => openCodeLimits(await environment()),
    nativeConfig: openCodeNativeConfig(environment),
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
