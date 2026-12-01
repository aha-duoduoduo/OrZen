import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { Extension, HostApi } from '../../contracts/extensions.ts';
import { KeyedMutex } from '../../contracts/keyed-mutex.ts';
import { HostError } from '../../contracts/errors.ts';
import { mimeType } from '../../contracts/media-types.ts';
import { conversationFile, replaceFile } from '../shared/files.ts';
import { iconMethods } from './icon-methods.ts';
import { inside, roots } from './paths.ts';
import { projectEntries, rank } from './search.ts';

const MAX_ENTRIES = 500;
const CHUNK_BYTES = 1024 * 1024;
const WRITE_BYTES = 4 * 1024 * 1024;
const PROJECT_MARKERS = ['.git', 'package.json', 'Package.swift', 'project.yml', 'Cargo.toml', 'go.mod', 'pyproject.toml'];
// Folders in a macOS home directory that never hold the user's projects.
const HIDDEN_HOME_FOLDERS = new Set(['Library', 'Applications', 'Movies', 'Music', 'Pictures', 'Public']);

export interface DirectoryListing {
  path: string;
  name: string;
  parent: string | null;
  isProject: boolean;
  entries: { name: string; path: string; isProject: boolean }[];
}

export interface FileEntry {
  name: string;
  /// Relative to the conversation's working directory.
  path: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: string;
}

/// This machine's files, for clients: folders to start a conversation in (`files.folders`); what
/// is in a conversation's working directory (`files.list`, `files.read`), such as the
/// deliverables an agent put in `outputs/` or an image it made; changing a text file shown on a
/// card (`files.write`); and a project's files by name,
/// to mention after “@” (`files.search`); the pictures that may be a project's own mark
/// (`files.icon`), and the one an agent sets (`set_project_icon`). Only the home directory is reachable, and the default
/// working directory when it lies outside it (a container's projects: `/projects` beside
/// `HOME=/home/orzen`).
export function files(given: { iconCheckMs?: number } = {}): Extension {
  return {
    name: 'files',
    description: '浏览文件夹、查看与下载对话工作目录里的文件',
    setup(host) {
      const root = host.paths.home;
      const start = host.paths.defaultDirectory;
      const reachable = () => roots(root, start);
      host.method('folders', async params =>
        folders(await reachable(), typeof params.path === 'string' && params.path ? params.path : start));

      host.method('list', async params => {
        const base = await workingDirectory(host, params.conversationId);
        const path = await inside(await reachable(), join(base, typeof params.path === 'string' ? params.path : ''));
        if (!(await stat(path)).isDirectory()) throw new HostError('invalid', '这不是一个文件夹');
        const entries = (await readdir(path, { withFileTypes: true }))
          .filter(entry => !entry.name.startsWith('.') && (entry.isFile() || entry.isDirectory()))
          .slice(0, MAX_ENTRIES);
        const listed = await Promise.all(entries.map(async (entry): Promise<FileEntry> => {
          const info = await stat(join(path, entry.name));
          return {
            name: entry.name, path: relative(base, join(path, entry.name)), kind: entry.isDirectory() ? 'folder' : 'file',
            size: info.size, modifiedAt: info.mtime.toISOString()
          };
        }));
        return {
          path: relative(base, path),
          entries: listed.sort((a, b) => (a.kind === b.kind ? byName(a.name, b.name) : a.kind === 'folder' ? -1 : 1))
        };
      });

      /// The project's files and folders that match `query`, best first. The project is the
      /// conversation's, or before there is one, `cwd`.
      host.method('search', async params => {
        const base = typeof params.conversationId === 'string' ? await workingDirectory(host, params.conversationId)
          : typeof params.cwd === 'string' && params.cwd ? await inside(await reachable(), params.cwd)
          : undefined;
        if (!base) throw new HostError('invalid', '缺少参数 conversationId 或 cwd');
        const limit = Math.min(Math.max(Math.trunc(Number(params.limit)) || 20, 1), 100);
        return { entries: rank(await projectEntries(base), typeof params.query === 'string' ? params.query : '', limit) };
      });

      iconMethods(host, reachable, root, given.iconCheckMs);

      /// A file in pieces of up to 1 MiB, base64 encoded; `nextOffset` is null after the last one.
      /// The path is absolute, or relative to the conversation's working directory, or to a chat's
      /// `outputs/` (`conversationFile`), as agents report the files they make.
      const writing = new KeyedMutex();
      host.method('read', async params => {
        if (typeof params.path !== 'string' || !params.path) throw new HostError('invalid', '缺少参数 path');
        const target = await namedFile(host, params.conversationId, params.path);
        const path = await inside(await reachable(), target);
        const info = await stat(path);
        if (!info.isFile()) throw new HostError('invalid', '这不是一个文件');
        const offset = Math.max(0, Math.min(Number(params.offset) || 0, info.size));
        const length = Math.min(CHUNK_BYTES, info.size - offset);
        const handle = await open(path, 'r');
        try {
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          // Cut short while it was read: not handed on as if whole, the end filled with zeros.
          if (bytesRead < length) throw new HostError('conflict', '读取时文件被改短了，请重新打开');
          return {
            name: basename(path), mimeType: mimeType(path),
            size: info.size, offset, data: buffer.toString('base64'),
            nextOffset: offset + length < info.size ? offset + length : null
          };
        } finally {
          await handle.close();
        }
      });

      /// Replaces what a file says, all at once: the reader sees the old file or the new one. It
      /// must be there already. `baseSha256`: what the writer last read, refused as a conflict
      /// when the file has changed since.
      host.method('write', async params => {
        if (typeof params.path !== 'string' || !params.path) throw new HostError('invalid', '缺少参数 path');
        if (typeof params.data !== 'string') throw new HostError('invalid', '缺少参数 data');
        const data = Buffer.from(params.data, 'base64');
        if (data.length > WRITE_BYTES) throw new HostError('invalid', '文件太大');
        const target = await namedFile(host, params.conversationId, params.path);
        const path = await inside(await reachable(), target);
        // The check that it has not changed and the write are one step for each file: of two
        // devices saving at once, the second hears it changed.
        return writing.run(path, async () => {
          const info = await stat(path);
          if (!info.isFile()) throw new HostError('invalid', '这不是一个文件');
          if (typeof params.baseSha256 === 'string' && sha256(await readFile(path)) !== params.baseSha256) {
            throw new HostError('conflict', '文件已被改动');
          }
          await replaceFile(path, data, info.mode & 0o7777);
          return { size: data.length, sha256: sha256(data) };
        });
      });

      /// A copy of the file as an attachment, which plays by address and does not change: for a
      /// video or a sound named by a path no turn kept (`docs/rich-media.md`).
      host.method('keep', async params => {
        if (typeof params.path !== 'string' || !params.path) throw new HostError('invalid', '缺少参数 path');
        const target = await namedFile(host, params.conversationId, params.path);
        const path = await inside(await reachable(), target);
        if (!(await stat(path)).isFile()) throw new HostError('invalid', '这不是一个文件');
        return { attachment: await host.media.keepFile(host.read.requireConversation(params.conversationId).id, path) };
      });
    }
  };
}

async function workingDirectory(host: HostApi, conversationId: unknown): Promise<string> {
  return realpath(host.read.requireConversation(conversationId).cwd);
}

/// A file a client names for a conversation, a relative path found as the conversation's answers
/// mean it.
async function namedFile(host: HostApi, conversationId: unknown, path: string): Promise<string> {
  if (isAbsolute(path)) return path;
  return conversationFile(await workingDirectory(host, conversationId), host.read.requireConversation(conversationId).kind, path);
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function folders(roots: string[], requested: string): Promise<DirectoryListing> {
  const path = await inside(roots, requested);
  const home = roots[0];
  if (!(await stat(path)).isDirectory()) throw new HostError('invalid', '这不是一个文件夹');
  const children = (await readdir(path, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .filter(entry => path !== home || !HIDDEN_HOME_FOLDERS.has(entry.name))
    .map(entry => entry.name)
    .sort(byName)
    .slice(0, MAX_ENTRIES);
  const entries = await Promise.all(children.map(async name => ({ name, path: join(path, name), isProject: await isProject(join(path, name)) })));
  return {
    path,
    name: path === home ? '个人' : basename(path),
    // A folder that can be reached is the top: above it, nothing can be.
    parent: roots.includes(path) ? null : dirname(path),
    isProject: await isProject(path),
    entries
  };
}

async function isProject(path: string): Promise<boolean> {
  for (const marker of PROJECT_MARKERS) {
    if (await stat(join(path, marker)).then(() => true, () => false)) return true;
  }
  return false;
}

function byName(a: string, b: string): number {
  return a.localeCompare(b, 'zh-Hans', { numeric: true, sensitivity: 'base' });
}

export default files;
