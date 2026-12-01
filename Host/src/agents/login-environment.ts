import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { CONVERSATION_VARIABLE } from '../contracts/agents.ts';

const MARKER = 'ORZEN_LOGIN_ENVIRONMENT';

/// The environment of the user's login shell, the one a terminal window has, read once. Agents
/// started from a LaunchAgent or a container would otherwise miss the PATH and variables the user
/// set up. Only what follows the marker is read, so anything a profile prints is ignored.
// A systemd service has no SHELL; the account's own login shell is what a terminal would run.
export function loginEnvironment(shell = process.env.SHELL || userInfo().shell || '/bin/sh'): () => Promise<NodeJS.ProcessEnv> {
  let environment: Promise<NodeJS.ProcessEnv> | null = null;
  return () => {
    environment ??= new Promise(resolve => {
      execFile(
        shell,
        ['-lc', `printf '%s\\0' ${MARKER}; exec env -0`],
        { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
        (error, stdout) => resolve(parseEnvironment(error ? '' : String(stdout)))
      );
    });
    return environment;
  };
}

function parseEnvironment(shellOutput: string): NodeJS.ProcessEnv {
  const marker = `${MARKER}\0`;
  const start = shellOutput.lastIndexOf(marker);
  const login: NodeJS.ProcessEnv = {};
  if (start >= 0) {
    for (const entry of shellOutput.slice(start + marker.length).split('\0')) {
      const separator = entry.indexOf('=');
      if (separator > 0) login[entry.slice(0, separator)] = entry.slice(separator + 1);
    }
  }
  const environment = { ...process.env, ...login };
  // A Host started from inside Claude Code must not make the agents it runs think they are nested:
  // a Claude Code that sees itself as a child session, for one, keeps no record of it.
  for (const name of NESTING_MARKERS) delete environment[name];
  // The Host's own: an agent is no owner of the Host, and its conversation is set for each session.
  for (const name of HOST_PRIVATE) delete environment[name];
  return environment;
}

const HOST_PRIVATE = ['ORZEN_TOKEN', 'ORZEN_TOKEN_FILE', CONVERSATION_VARIABLE];

const NESTING_MARKERS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_EFFORT',
  'CLAUDE_PID', 'AI_AGENT'
];
