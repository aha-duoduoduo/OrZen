import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WorkLeft } from '../../contracts/errors.ts';

const LIST_WAIT_MS = 2_000;
const END_WAIT_MS = 3_000;
const run = promisify(execFile);

/// The shells of the commands a Claude Code process runs now. Each is the leader of a session of its
/// own, started from a snapshot of the user's shell; its MCP servers and hooks are not among them
/// (2.1.358, 2026-12-28).
export async function commandShells(pid: number): Promise<number[]> {
  if (process.platform === 'win32') return [];
  const { stdout } = await run('ps', ['-ww', '-A', '-o', 'pid=,ppid=,pgid=,command='], { timeout: LIST_WAIT_MS, maxBuffer: 64 * 1024 ** 2 });
  return stdout.split('\n').flatMap(line => {
    const [, shell, parent, group, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return shell && shell === group && Number(parent) === pid && command!.includes('/shell-snapshots/') ? [Number(shell)] : [];
  });
}

/// Ends all that still runs in the sessions of these shells, which each of a command's jobs is in,
/// whatever its process group and whether its shell has ended. Fails when some do not end.
export async function endSessions(shells: number[]): Promise<void> {
  if (!shells.length) return;
  const deadline = Date.now() + END_WAIT_MS;
  for (;;) {
    const left = await members(shells);
    if (!left.length) return;
    if (Date.now() > deadline) throw new WorkLeft(`${left.length} processes still run`);
    for (const pid of left) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ended meanwhile.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/// macOS's ps does not tell a process's session; its system Perl can ask for it (getsid is 310).
async function members(shells: number[]): Promise<number[]> {
  const { stdout } = process.platform === 'darwin'
    ? await run('/usr/bin/perl', ['-e', 'for (`/bin/ps -A -o pid=,stat=`) { my ($p, $s) = split; print "$p ", syscall(310, $p + 0), " $s\\n" }'], { timeout: LIST_WAIT_MS })
    : await run('ps', ['-A', '-o', 'pid=,sid=,stat='], { timeout: LIST_WAIT_MS });
  return stdout.split('\n').flatMap(line => {
    const [pid, session, state] = line.trim().split(/\s+/);
    return shells.includes(Number(session)) && !state?.startsWith('Z') ? [Number(pid)] : [];
  });
}
