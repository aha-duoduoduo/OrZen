import { spawn } from 'node:child_process';
import { constants, existsSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { identity } from '../identity.ts';
import { type AppSearch, macApp } from './mac-apps.ts';

export const UCU_APP_ID = 'com.infinite-explorations.UCU';
const PROBE_TIMEOUT_MS = 10_000;
const MISS_CACHE_MS = 10 * 60_000;

export interface UcuRuntime {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  /// Contents of `/proc/version`, for testing WSL detection.
  procVersion?: string | null;
  /// Runs a program with stdin closed and returns whether it exited 0 and its stdout.
  run?: (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<{ ok: boolean; stdout: string }>;
  executable?: (path: string) => Promise<boolean>;
  /// Bypass cached WSL lookup (used on explicit re-bundle).
  fresh?: boolean;
  now?: () => number;
}

const wslCache = new Map<string, { program: string | null; checkedAt: number }>();

export function clearUcuCache(): void {
  wslCache.clear();
}

function readProcVersion(runtime?: UcuRuntime): string {
  if (runtime && 'procVersion' in runtime) return runtime.procVersion ?? '';
  try {
    return readFileSync('/proc/version', 'utf8');
  } catch {
    return '';
  }
}

export function isWsl(runtime?: UcuRuntime): boolean {
  if ((runtime?.platform ?? process.platform) !== 'linux') return false;
  return /microsoft|wsl/i.test(readProcVersion(runtime));
}

/// On WSL, Linux environment variables are not forwarded to Windows `.exe` processes unless named
/// in `WSLENV` (verified on Windows WSL 2026-12-19: without `WSLENV`, `ucu.exe mcp` cannot see
/// `ORZEN_CONVERSATION_ID`, so its approval prompts cannot attach to the conversation).
export function withWslEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  runtime?: UcuRuntime
): NodeJS.ProcessEnv {
  if (!isWsl(runtime) || !names.length) return env;
  const existing = (env.WSLENV ?? '').split(':').filter(Boolean);
  const seen = new Set(existing.map(entry => entry.split('/')[0]));
  const added = names.filter(name => name && !seen.has(name));
  if (!added.length) return env;
  return { ...env, WSLENV: [...existing, ...added].join(':') };
}

/// Whether an extension runs in the machine's own Host, the one in its usual folder, which alone
/// works with the user's UCU: a Host started for a test, in a folder of its own, answered real
/// system dialogs on 2026-11-29. Headless Linux servers and Synology NAS never match.
export function inMachineHost(paths: { home: string; data: string }, extension: string, runtime?: UcuRuntime): boolean {
  const plat = runtime?.platform ?? process.platform;
  if (plat === 'darwin') {
    return paths.data === join(paths.home, 'Library', 'Application Support', identity.hostFolder, 'extension-data', extension);
  }
  if (plat === 'linux' && isWsl(runtime)) {
    const env = runtime?.environment ?? process.env;
    const root = env.XDG_DATA_HOME || join(paths.home, '.local', 'share');
    return paths.data === join(root, 'orzen-host', 'extension-data', extension);
  }
  return false;
}

export type UcuSearch = AppSearch;

export async function ucuProgram(home: string, search: UcuSearch = {}, runtime: UcuRuntime = {}): Promise<string | null> {
  const plat = runtime.platform ?? process.platform;
  const isExecutable = runtime.executable ?? executable;
  if (plat === 'darwin') {
    const link = join(home, '.local', 'bin', 'ucu');
    if (await isExecutable(link)) return link;
    const app = await macApp('UCU.app', UCU_APP_ID, home, search);
    const program = app && join(app, 'Contents', 'MacOS', 'ucu');
    return program && await isExecutable(program) ? program : null;
  }
  if (plat === 'linux' && isWsl(runtime)) {
    return wslUcuProgram(home, runtime);
  }
  return null;
}

async function wslUcuProgram(home: string, runtime: UcuRuntime): Promise<string | null> {
  const run = runtime.run ?? runQuiet;
  const isExecutable = runtime.executable ?? executable;
  const now = runtime.now ?? Date.now;
  const cached = !runtime.fresh ? wslCache.get(home) : undefined;
  if (cached) {
    if (cached.program && await isExecutable(cached.program)) return cached.program;
    if (!cached.program && now() - cached.checkedAt < MISS_CACHE_MS) return null;
  }

  const toWsl = async (windowsPath: string): Promise<string | null> => {
    const trimmed = windowsPath.trim();
    if (!trimmed) return null;
    const converted = await run('wslpath', ['-u', trimmed], { timeoutMs: PROBE_TIMEOUT_MS });
    const value = converted.ok ? converted.stdout.trim() : '';
    return value || null;
  };

  const cDrive = await toWsl('C:\\') ?? '/mnt/c';
  const winCwd = existsSync(cDrive) ? cDrive : undefined;
  const system32 = join(cDrive, 'Windows', 'System32');
  const winTool = async (name: string): Promise<string> => {
    const full = join(system32, name);
    return await isExecutable(full) ? full : name;
  };

  const tried = new Set<string>();
  const tryCandidate = async (candidate: string | null): Promise<string | null> => {
    if (!candidate || tried.has(candidate)) return null;
    tried.add(candidate);
    if (!await isExecutable(candidate)) return null;
    const probe = await run(candidate, ['version'], { timeoutMs: PROBE_TIMEOUT_MS });
    return probe.ok ? candidate : null;
  };

  let found: string | null = null;

  // 1. Current Windows user's registry entry (written by UCU's Windows installer).
  const regExe = await winTool('reg.exe');
  const reg = await run(regExe, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UCU', '/v', 'InstallLocation'], { cwd: winCwd, timeoutMs: PROBE_TIMEOUT_MS });
  if (reg.ok) {
    const match = /InstallLocation\s+REG_\w+\s+(.+)/i.exec(reg.stdout);
    if (match?.[1]) {
      const base = match[1].trim().replace(/[\\/]+$/, '');
      found = await tryCandidate(await toWsl(`${base}\\bin\\ucu.exe`));
    }
  }

  // 2. Current Windows user's %LOCALAPPDATA%\Programs\UCU\bin\ucu.exe.
  if (!found) {
    const cmdExe = await winTool('cmd.exe');
    const localAppData = await run(cmdExe, ['/d', '/c', 'echo %LOCALAPPDATA%'], { cwd: winCwd, timeoutMs: PROBE_TIMEOUT_MS });
    if (localAppData.ok) {
      const value = localAppData.stdout.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.includes('%LOCALAPPDATA%'));
      if (value) found = await tryCandidate(await toWsl(`${value.replace(/[\\/]+$/, '')}\\Programs\\UCU\\bin\\ucu.exe`));
    }
  }

  // 3. Current WSL user's own ~/.local/bin/ucu link (never scan other Windows accounts).
  if (!found) found = await tryCandidate(join(home, '.local', 'bin', 'ucu'));

  wslCache.set(home, { program: found, checkedAt: now() });
  return found;
}

function runQuiet(command: string, args: string[], options: { cwd?: string; timeoutMs?: number } = {}): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout });
    };
    let child;
    try {
      child = spawn(command, args, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ ok: false, stdout: '' });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, options.timeoutMs ?? PROBE_TIMEOUT_MS);
    timer.unref();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.once('error', () => finish(false));
    child.once('exit', code => finish(code === 0));
  });
}

function executable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(() => true, () => false);
}
