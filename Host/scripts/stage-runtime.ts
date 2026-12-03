// Stages a runtime of the Host for the launcher: copies a Host source folder into
// `<root>/.staging-*`, installs its dependencies there, checks that its modules load, and only
// then makes it `<root>/versions/<version>/`. The version's name is the one line on stdout;
// progress and errors go to stderr. It uses Node's own modules only, and the Host's version.ts,
// which does too: the running Host stages its successor with its own copy of this script, and the
// install scripts use the repository's.
//
//   node --disable-warning=ExperimentalWarning scripts/stage-runtime.ts --source <Host 源码目录> --root <运行时目录>
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { IDENTITY_FILE, identityFile } from '../src/identity.ts';
import { sourceCommit } from '../src/server/version.ts';

const REQUIRED = ['src', 'bin', 'package.json', 'package-lock.json'];
const OPTIONAL = ['scripts', 'launcher', '.npmrc', 'tunnel', 'skills'];
/// A staging folder this old was left by a run that did not finish.
const ABANDONED_MS = 6 * 60 * 60_000;
/// npm and the scripts it runs find this Node first, also under launchd's short PATH.
const NODE_DIRECTORY = dirname(process.execPath);
const ENVIRONMENT = { ...process.env, PATH: [NODE_DIRECTORY, process.env.PATH].filter(Boolean).join(delimiter) };

function run(command: string, args: string[], cwd: string, timeout = 120_000): Promise<string> {
  return new Promise((done, fail) => execFile(command, args, { cwd, env: ENVIRONMENT, timeout, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (!error) return done(stdout);
    // All of it for the log; the error says why in one line.
    const said = String(stderr || stdout).trim();
    if (said) process.stderr.write(`${said}\n`);
    fail(new Error(cause(said) ?? error.message));
  }));
}

/// The line of a failed program's output that says why: when Node stopped on an uncaught error,
/// that error's own line rather than the stack and the “Node.js v22…” line it ends with.
function cause(output: string): string | undefined {
  const lines = output.split('\n').map(line => line.trim()).filter(Boolean);
  const crashed = lines.at(-1)?.startsWith('Node.js v');
  const said = lines.filter(line => !line.startsWith('at ') && !line.startsWith('Node.js v') && !line.startsWith('(Use `node'));
  return (crashed ? said.findLast(line => /^[A-Za-z]*Error( \[[A-Z0-9_]+\])?:/.test(line)) : undefined) ?? said.at(-1);
}

const step = (name: string) => process.stderr.write(`暂存：${name}\n`);

function option(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`缺少参数 ${name}`);
  return resolve(value);
}

function versionName(commit: string): string {
  const time = new Date();
  const two = (value: number) => String(value).padStart(2, '0');
  return `${time.getFullYear()}${two(time.getMonth() + 1)}${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}${two(time.getSeconds())}-${commit}`;
}

async function removeAbandoned(root: string): Promise<void> {
  for (const entry of await readdir(root)) {
    if (!entry.startsWith('.staging-')) continue;
    const path = join(root, entry);
    if (Date.now() - (await stat(path)).mtimeMs > ABANDONED_MS) await rm(path, { recursive: true, force: true });
  }
}

/// Imports what the Host would load: the kernel, each adapter and each built-in extension. It
/// prints the schema's version, so that comes from the staged code itself.
const PREFLIGHT = `
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
const src = join(process.cwd(), 'src');
const modules = [join(src, 'app.ts'), join(src, 'config.ts')];
for (const name of readdirSync(join(src, 'agents'))) {
  if (existsSync(join(src, 'agents', name, 'driver.ts'))) modules.push(join(src, 'agents', name, 'driver.ts'));
}
for (const name of readdirSync(join(src, 'extensions'))) {
  const entry = name.endsWith('.ts') ? join(src, 'extensions', name) : join(src, 'extensions', name, 'index.ts');
  if (existsSync(entry)) modules.push(entry);
}
for (const module of modules) {
  try {
    await import(pathToFileURL(module).href);
  } catch (error) {
    console.error(relative(process.cwd(), module) + ' 无法加载：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}
const { SCHEMA_VERSION } = await import(pathToFileURL(join(src, 'store', 'database.ts')).href);
if (!Number.isInteger(SCHEMA_VERSION)) throw new Error('src/store/database.ts 没有导出 SCHEMA_VERSION');
console.log(SCHEMA_VERSION);
`;

/// A staged runtime rather than a source folder: it has its dependencies, installed for it.
function prebuilt(source: string): boolean {
  return existsSync(join(source, '.install-complete')) && existsSync(join(source, 'node_modules'));
}

async function stage(source: string, root: string): Promise<string> {
  for (const entry of REQUIRED) {
    if (!existsSync(join(source, entry))) throw new Error(`${source} 不是 Host 的源码目录：缺少 ${entry}`);
  }
  await mkdir(join(root, 'versions'), { recursive: true });
  await removeAbandoned(root);
  const staging = await mkdtemp(join(root, '.staging-'));
  try {
    step('复制源码');
    for (const entry of [...REQUIRED, ...OPTIONAL]) {
      if (!existsSync(join(source, entry))) continue;
      // A linked entry (a worktree's tunnel/, the main checkout's) is copied as what it links to.
      await cp(join(source, entry), join(staging, entry), { recursive: true, dereference: true, filter: path => basename(path) !== '.DS_Store' });
    }
    // The app's identity, from the repository's Config/ when the source is the repository's Host/.
    await cp(identityFile(source), join(staging, IDENTITY_FILE));
    await chmod(join(staging, 'bin', 'orzen-host'), 0o755);
    // The commit the source is at; source fetched from another Host comes with it written down.
    // `hello` reports it; the Host reads it from here (see src/server/version.ts).
    const built = sourceCommit(source);
    if (built) await writeFile(join(staging, 'build.json'), `${JSON.stringify(built)}\n`);

    if (prebuilt(source)) {
      // A staged runtime, as the Mac app carries one: its dependencies come with it, and its Node
      // has no npm.
      step('复制依赖');
      await cp(join(source, 'node_modules'), join(staging, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    } else {
      step('安装依赖');
      // Optional dependencies hold the Agent SDK's own Claude Code build; the Host runs the user's
      // installed `claude` instead.
      const npm = existsSync(join(NODE_DIRECTORY, 'npm')) ? join(NODE_DIRECTORY, 'npm') : 'npm';
      await run(npm, ['ci', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund'], staging, 600_000);
    }

    step('预检');
    const output = await run(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', PREFLIGHT], staging);
    const migrations = Number(output.trim().split('\n').at(-1));
    await writeFile(join(staging, 'schema.json'), `${JSON.stringify({ migrations })}\n`);

    const version = versionName(built?.commit ?? 'local');
    const target = join(root, 'versions', version);
    if (existsSync(target)) throw new Error(`版本 ${version} 已经存在`);
    await rename(staging, target);
    await writeFile(join(target, '.install-complete'), `${version}\n`);
    step(`完成 ${version}`);
    return version;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

try {
  process.stdout.write(`${await stage(option('--source'), option('--root'))}\n`);
} catch (error) {
  process.stderr.write(`暂存失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
