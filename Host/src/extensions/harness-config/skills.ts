import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { NativeSkillFolders } from '../../contracts/agents.ts';
import { HostError } from '../../contracts/errors.ts';
import { replaceFolder } from '../shared/files.ts';

const run = promisify(execFile);
/// Not part of a skill, and what makes a folder differ from its copy for no reason.
const SKIPPED = /^(\.DS_Store|node_modules|\.git|__pycache__)$/;
/// One message's worth; the socket takes 16 MB and base64 adds a third.
const PAGE_BYTES = 4 * 1024 * 1024;
const INCOMING = '.orzen-incoming-';
const INCOMING_KEPT_MS = 60 * 60 * 1000;
const CLONE_TIMEOUT_MS = 2 * 60 * 1000;
const SEARCH_DEPTH = 4;

export interface SkillSummary {
  hash: string;
  size: number;
  /// When any of its files last changed, in milliseconds since the epoch.
  modified: number;
  description: string;
}

/// Part of a file on its way to another machine.
export interface SkillChunk {
  path: string;
  mode: number;
  offset: number;
  /// Base64.
  data: string;
}

export interface SkillCursor {
  file: number;
  offset: number;
}

/// Names a folder holds: a skill is a folder with a SKILL.md, or a link to one that is gone.
export async function skillsIn(folder: string): Promise<{ name: string; path: string; broken: boolean }[]> {
  const entries = await readdir(folder).catch(() => [] as string[]);
  const found = await Promise.all(entries.filter(name => !name.startsWith('.')).map(async name => {
    const path = join(folder, name);
    const target = await stat(path).catch(() => null);
    if (!target) return (await lstat(path).catch(() => null))?.isSymbolicLink() ? { name, path, broken: true } : null;
    return target.isDirectory() && existsSync(join(path, 'SKILL.md')) ? { name, path, broken: false } : null;
  }));
  return found.filter(entry => entry !== null);
}

/// The skill's files, links followed, in an order every machine agrees on.
async function files(root: string): Promise<string[]> {
  const seen = new Set<string>();
  const walk = async (folder: string): Promise<string[]> => {
    const real = await realpath(folder);
    if (seen.has(real)) return [];
    seen.add(real);
    const names = (await readdir(folder)).filter(name => !SKIPPED.test(name)).sort();
    const nested = await Promise.all(names.map(async name => {
      const path = join(folder, name);
      const entry = await stat(path).catch(() => null);
      return entry?.isDirectory() ? walk(path) : entry?.isFile() ? [path] : [];
    }));
    return nested.flat();
  };
  return walk(root);
}

export async function summarize(folder: string): Promise<SkillSummary> {
  const digest = createHash('sha256');
  let size = 0;
  let modified = 0;
  for (const file of await files(folder)) {
    const [bytes, entry] = await Promise.all([readFile(file), stat(file)]);
    digest.update(relative(folder, file)).update('\0').update(bytes);
    size += bytes.length;
    modified = Math.max(modified, entry.mtimeMs);
  }
  const text = await readFile(join(folder, 'SKILL.md'), 'utf8').catch(() => '');
  return { hash: digest.digest('hex').slice(0, 16), size, modified: Math.round(modified), description: frontMatter(text).description ?? '' };
}

function frontMatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  return Object.fromEntries(match[1]!.split(/\r?\n/).flatMap(line => {
    const separator = line.indexOf(':');
    return separator > 0 ? [[line.slice(0, separator).trim(), line.slice(separator + 1).trim().replace(/^["']|["']$/g, '')]] : [];
  }));
}

/// One message of the skill's files, from where the last ended. A large file comes in parts.
export async function readPage(folder: string, cursor: SkillCursor | null): Promise<{ chunks: SkillChunk[]; next: SkillCursor | null }> {
  const list = await files(folder);
  const chunks: SkillChunk[] = [];
  let index = cursor?.file ?? 0;
  let offset = cursor?.offset ?? 0;
  let room = PAGE_BYTES;
  while (index < list.length && room > 0) {
    const path = list[index]!;
    const handle = await open(path, 'r');
    try {
      const { size, mode } = await handle.stat();
      // A file cut short since the last page has nothing more past its end.
      const length = Math.max(0, Math.min(size - offset, room));
      const bytes = Buffer.alloc(length);
      const { bytesRead } = length ? await handle.read(bytes, 0, length, offset) : { bytesRead: 0 };
      chunks.push({ path: relative(folder, path), mode: mode & 0o777, offset, data: bytes.subarray(0, bytesRead).toString('base64') });
      room -= length;
      offset += bytesRead;
      if (offset >= size || bytesRead < length) {
        index += 1;
        offset = 0;
      }
    } finally {
      await handle.close();
    }
  }
  return { chunks, next: index < list.length ? { file: index, offset } : null };
}

export async function receive(place: string, upload: string, chunks: SkillChunk[]): Promise<string> {
  if (!/^[A-Za-z0-9-]+$/.test(upload)) throw new HostError('invalid', '上传编号不对');
  const incoming = join(place, `${INCOMING}${upload}`);
  await mkdir(incoming, { recursive: true });
  for (const chunk of chunks) {
    const path = join(incoming, chunk.path);
    const inside = relative(incoming, path);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`)) throw new HostError('invalid', '路径不对');
    if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0) throw new HostError('invalid', '位置不对');
    await mkdir(dirname(path), { recursive: true });
    const bytes = Buffer.from(chunk.data, 'base64');
    // Each part goes where it belongs in the file, in whatever order the parts come.
    const handle = await open(path, existsSync(path) ? 'r+' : 'w', fileMode(chunk.mode));
    try {
      await handle.write(bytes, 0, bytes.length, chunk.offset);
    } finally {
      await handle.close();
    }
  }
  return incoming;
}

/// What can run stays runnable; a read-only copy would only get in the way of replacing it.
const fileMode = (mode: number) => 0o644 | (mode & 0o111);

/// Uploads a failed copy left behind.
export async function sweepIncoming(place: string): Promise<void> {
  for (const name of await readdir(place).catch(() => [] as string[])) {
    if (!name.startsWith(INCOMING)) continue;
    const path = join(place, name);
    const entry = await stat(path).catch(() => null);
    if (entry && Date.now() - entry.mtimeMs > INCOMING_KEPT_MS) await removeFolder(path);
  }
}

/// Makes `incoming` the skill `name` in the folder, in place of anything there.
export async function install(incoming: string, folder: string, name: string): Promise<void> {
  if (!existsSync(join(incoming, 'SKILL.md'))) throw new HostError('invalid', '这个文件夹里没有 SKILL.md');
  await mkdir(folder, { recursive: true });
  await replaceFolder(incoming, join(folder, name), removeFolder);
}

/// Gone, also when read-only. A link goes without touching what it points at.
export async function removeFolder(path: string): Promise<void> {
  const entry = await lstat(path).catch(() => null);
  if (!entry) return;
  if (entry.isDirectory()) await makeWritable(path);
  await rm(path, { recursive: true, force: true });
}

async function makeWritable(folder: string): Promise<void> {
  await chmod(folder, 0o755);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeWritable(join(folder, entry.name));
  }
}

/// An agent leaves a folder other agents share: those that read this skill from there, or through a
/// link to it, keep it in folders of their own.
export async function leaveShared(shared: string, name: string, others: NativeSkillFolders[]): Promise<void> {
  const path = join(shared, name);
  if (!(await lstat(path).catch(() => null))) return;
  const real = await realpath(path).catch(() => null);
  const keeping = (await Promise.all(others.map(async other => {
    const own = join(other.own, name);
    const entry = await lstat(own).catch(() => null);
    // An agent linked to this folder reads it from here as well, whichever folders it has.
    if (entry?.isSymbolicLink() && real && await realpath(own).catch(() => null) === real) {
      await rm(own);
      return [other];
    }
    return other.shared === shared && !entry ? [other] : [];
  }))).flat();
  for (const other of keeping) {
    await mkdir(other.own, { recursive: true });
    await cp(path, join(other.own, name), { recursive: true, dereference: true });
    await makeWritable(join(other.own, name));
  }
  await removeFolder(path);
}

/// A skill from a git repository: the repository itself, a path in it, or its only one. A GitHub
/// address may name the branch and the path, as a browser shows them.
export async function cloneSkill(url: string, path: string | null): Promise<{ folder: string; name: string; remove: () => Promise<void> }> {
  const parsed = /^(https:\/\/github\.com\/[^/]+\/[^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+?))?\/?$/.exec(url);
  const repository = parsed?.[1] ?? url;
  const inside = path || parsed?.[3] || '';
  const place = await mkdtemp(join(tmpdir(), `orzen-skill-${randomBytes(2).toString('hex')}-`));
  const remove = () => rm(place, { recursive: true, force: true });
  try {
    await run('git', ['clone', '--quiet', '--depth', '1', ...(parsed?.[2] ? ['--branch', parsed[2]] : []), '--', repository, join(place, 'repository')], {
      timeout: CLONE_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https:http:ssh:git' }
    }).catch((error: { stderr?: string; message: string }) => {
      throw new HostError('invalid', `克隆失败：${error.stderr?.trim() || error.message}`);
    });
    const root = join(place, 'repository');
    const start = join(root, inside);
    if (relative(root, start).startsWith('..')) throw new HostError('invalid', '路径不对');
    const found = await skillFolders(start, SEARCH_DEPTH);
    if (!found.length) throw new HostError('invalid', '这里没有 SKILL.md');
    if (found.length > 1) throw new HostError('invalid', `这里有 ${found.length} 个 Skill：${found.map(folder => basename(folder)).join('、')}。请写上其中一个的路径`);
    const folder = found[0]!;
    const repositoryName = basename(repository).replace(/\.git$/, '');
    return { folder, name: folder === root ? repositoryName : basename(folder), remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

async function skillFolders(folder: string, depth: number): Promise<string[]> {
  if (existsSync(join(folder, 'SKILL.md'))) return [folder];
  if (depth === 0) return [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.filter(entry => entry.isDirectory() && !SKIPPED.test(entry.name)).map(entry => skillFolders(join(folder, entry.name), depth - 1)));
  return nested.flat();
}

/// A copy of a skill folder made next to where it goes, without what does not travel.
export async function stage(source: string, place: string): Promise<string> {
  const incoming = join(place, `${INCOMING}${randomBytes(4).toString('hex')}`);
  await mkdir(place, { recursive: true });
  await cp(source, incoming, { recursive: true, dereference: true, filter: path => !SKIPPED.test(basename(path)) });
  return incoming;
}
