import { execFile, spawn } from 'node:child_process';
import { access, constants, readFile, realpath } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const CHECK_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

export interface ProgramOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  /// The program's location as configured, looked at first.
  executablePath?: string | null;
}

/// The program `name`: where it is configured, then in the usual `places`, then on the PATH of the
/// environment it runs in.
export async function findProgram(name: string, places: string[], options: ProgramOptions): Promise<string | null> {
  const path = String((await options.environment()).PATH ?? '').split(':').filter(Boolean);
  for (const candidate of [options.executablePath, ...[...places, ...path].map(place => join(place, name))]) {
    if (!candidate) continue;
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next location.
    }
  }
  return null;
}

/// The version of the npm package a program is in, for one that does not start to say it; null for
/// one from elsewhere.
export async function packageVersion(command: string): Promise<string | null> {
  try {
    const { bin, version } = JSON.parse(await readFile(join(dirname(await realpath(command)), '..', 'package.json'), 'utf8')) as { bin?: unknown; version?: unknown };
    return bin && typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/// Whether a version is at least `wanted`; false when it says none.
export function atLeast(version: string | null | undefined, wanted: number[]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '')?.slice(1).map(Number);
  if (!parts) return false;
  for (let index = 0; index < 3; index++) if (parts[index] !== wanted[index]) return parts[index]! > wanted[index]!;
  return true;
}

/// What bringing a program up to date comes down to, whichever agent's it is. npm, and what it
/// installs, run on the Node this Host runs on.
export function programTools({ environment }: ProgramOptions) {
  const node = process.execPath;
  const npmPath = join(dirname(node), 'npm');
  // npm's own script, and Pi's, look for `node` on the PATH.
  const env = async (): Promise<NodeJS.ProcessEnv> => {
    const values = await environment();
    return { ...values, PATH: [dirname(node), values.PATH].filter(Boolean).join(delimiter) };
  };
  return {
    node,
    npm: npmPath,
    env,
    /// The version a program says it is; null when it does not start.
    version: async (path: string | null): Promise<string | null> => {
      if (!path) return null;
      try {
        const { stdout } = await promisify(execFile)(path, ['--version'], { env: await env(), timeout: CHECK_TIMEOUT_MS });
        return /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0] ?? null;
      } catch {
        return null;
      }
    },
    /// The newest version of an npm package and what Node it wants.
    view: async (name: string): Promise<{ version: string | null; engines: string | null }> => {
      const { stdout } = await promisify(execFile)(npmPath, ['view', name, 'version', 'engines.node', '--json'], { env: await env(), timeout: CHECK_TIMEOUT_MS });
      const data = JSON.parse(stdout) as { version?: string; 'engines.node'?: string };
      return { version: data.version ?? null, engines: data['engines.node'] ?? null };
    },
    /// Runs an install or update to its end; what it last said is the error when it fails.
    run: async (command: string, args: string[]): Promise<void> => {
      const values = await env();
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, { env: values, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        const take = (text: string) => { output = (output + text).slice(-2000); };
        child.stdout.setEncoding('utf8').on('data', take);
        child.stderr.setEncoding('utf8').on('data', take);
        const timer = setTimeout(() => child.kill('SIGKILL'), INSTALL_TIMEOUT_MS);
        child.on('error', error => { clearTimeout(timer); reject(new Error(`运行 ${command} 失败：${error.message}`)); });
        child.on('close', code => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`更新失败：${output.trim().split('\n').slice(-3).join(' ') || `退出码 ${code}`}`));
        });
      });
    }
  };
}
