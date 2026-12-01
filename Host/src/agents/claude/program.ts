import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools, type ProgramOptions } from '../program.ts';

const LATEST_URL = 'https://downloads.claude.ai/claude-code-releases/latest';
/// Where Claude Code is looked for besides the PATH.
const PLACES = [join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];

export function findClaude(options: ProgramOptions): Promise<string | null> {
  return findProgram('claude', PLACES, options);
}

/// Claude Code updates itself, as Codex does. The newest is asked for at its own address, which
/// this machine's network may keep shut.
export function claudeProgram(options: ProgramOptions): AgentProgram {
  const tools = programTools(options);
  return {
    installable: false,
    version: async () => tools.version(await findClaude(options)),
    newest: async () => ({ version: (await latest()).trim() || null }),
    install: async () => {
      const path = await findClaude(options);
      if (!path) throw new Error('这台主机没有 Claude Code');
      await tools.run(path, ['update']);
    }
  };
}

/// The newest Claude Code, from where Claude Code itself asks. A network that shuts that address
/// shuts this too, as it means to.
async function latest(): Promise<string> {
  const response = await fetch(LATEST_URL, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`返回 ${response.status}`);
  return response.text();
}
