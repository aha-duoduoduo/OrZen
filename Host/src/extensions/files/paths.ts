import { realpath } from 'node:fs/promises';
import { HostError } from '../../contracts/errors.ts';
import { within } from '../shared/files.ts';

/// The folders that can be reached, as real paths: home first, then the default working directory
/// unless it is inside home.
export async function roots(home: string, start: string | undefined): Promise<string[]> {
  const found = await Promise.all([home, start].filter((path): path is string => !!path).map(path => realpath(path).catch(() => null)));
  const unique = [...new Set(found.filter((path): path is string => path !== null))];
  return unique.filter(path => !unique.some(other => other !== path && within(other, path)));
}

/// The real path, refused when it leads outside the folders that can be reached, symbolic links
/// included.
export async function inside(roots: string[], path: string): Promise<string> {
  const resolved = await realpath(path).catch(() => {
    throw new HostError('not_found', '文件不存在');
  });
  if (!roots.some(root => within(root, resolved))) throw new HostError('forbidden', '只能访问个人目录与默认工作目录中的文件');
  return resolved;
}
