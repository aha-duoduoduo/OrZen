import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools, type ProgramOptions } from '../program.ts';

const PACKAGE = '@openai/codex';
const PLACES = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];

export function findCodex(options: ProgramOptions): Promise<string | null> {
  return findProgram('codex', PLACES, options);
}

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
