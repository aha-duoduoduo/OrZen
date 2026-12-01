import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools, type ProgramOptions } from '../program.ts';

const PACKAGE = '@openai/codex';
/// Where Codex is looked for besides the PATH.
const PLACES = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

export function findCodex(options: ProgramOptions): Promise<string | null> {
  return findProgram('codex', PLACES, options);
}

/// Codex has its own way of updating itself, and knows how it was installed. It needs a login, so a
/// machine without it stays that way until someone signs in there.
export function codexProgram(options: ProgramOptions): AgentProgram {
  const tools = programTools(options);
  return {
    installable: false,
    version: async () => tools.version(await findCodex(options)),
    newest: () => tools.view(PACKAGE),
    install: async () => {
      const path = await findCodex(options);
      if (!path) throw new Error('这台主机没有 Codex');
      await tools.run(path, ['update']);
    }
  };
}
