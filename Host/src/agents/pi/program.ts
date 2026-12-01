import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentProgram } from '../../contracts/agents.ts';
import { findProgram, programTools, type ProgramOptions } from '../program.ts';

const PACKAGE = '@earendil-works/pi-coding-agent';
/// Where Pi is looked for besides the PATH: npm puts it beside Node, which the Host's PATH may not have.
const PLACES = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local', 'bin')];

export function findPi(options: ProgramOptions): Promise<string | null> {
  return findProgram('pi', PLACES, options);
}

/// Pi comes from npm, also onto a machine that has none: it signs in with `models.json`, which an
/// app can copy over.
export function piProgram(options: ProgramOptions): AgentProgram {
  const tools = programTools(options);
  const install = (version: string) => tools.run(tools.npm, ['install', '-g', `${PACKAGE}@${version}`, '--no-audit', '--no-fund']);
  return {
    installable: true,
    version: async () => tools.version(await findPi(options)),
    newest: () => tools.view(PACKAGE),
    install: async version => {
      await install(version);
      if (!await findPi(options)) await expose(tools.npm, tools.node, PLACES, await tools.env());
    },
    restore: install
  };
}

/// A script where the adapter looks, which runs what npm installed with this Node, whatever else the
/// machine has.
async function expose(npm: string, node: string, places: string[], environment: NodeJS.ProcessEnv): Promise<void> {
  const directory = places.find(writable);
  if (!directory) return;
  const { stdout } = await promisify(execFile)(npm, ['root', '-g'], { env: environment, timeout: 20_000 });
  const root = join(stdout.trim(), PACKAGE);
  const { bin } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { bin?: string | Record<string, string> };
  const cli = join(root, typeof bin === 'string' ? bin : bin?.pi ?? '');
  if (!existsSync(cli)) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'pi'), `#!/bin/sh\nexec "${node}" "${cli}" "$@"\n`, { mode: 0o755 });
}

function writable(directory: string): boolean {
  let place = directory;
  while (!existsSync(place)) {
    if (dirname(place) === place) return false;
    place = dirname(place);
  }
  try {
    accessSync(place, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
