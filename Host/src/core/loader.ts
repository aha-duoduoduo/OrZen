import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { Extension } from '../contracts/extensions.ts';
import type { ExtensionSource } from './extensions.ts';
import { errorText } from '../contracts/errors.ts';
import { digest, importExtension } from './extension-modules.ts';

const ENTRIES = ['index.ts', 'index.js'];

export interface FoundExtension {
  extension: Extension;
  source: ExtensionSource;
}

export interface ExtensionModule {
  kind: 'built-in' | 'local';
  key: string;
  entry: string;
  scope: string;
  digest: string;
}

export function scan(directory: string, kind: 'built-in' | 'local'): ExtensionModule[] {
  if (!existsSync(directory)) return [];
  const found: ExtensionModule[] = [];
  const shared: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    try {
      if (statSync(path).isDirectory()) {
        const entry = ENTRIES.map(file => join(path, file)).find(file => existsSync(file));
        if (entry) found.push({ kind, key: name, entry, scope: path + sep, digest: digest(path) });
        else if (kind === 'built-in') shared.push(digest(path));
      } else if (/\.(ts|js)$/.test(name) && !name.endsWith('.d.ts')) {
        found.push({ kind, key: name.replace(/\.(ts|js)$/, ''), entry: path, scope: path, digest: digest(path) });
      }
    } catch {
    }
  }
  return shared.length ? found.map(module => ({ ...module, digest: [module.digest, ...shared].join('.') })) : found;
}

/// The module's default export: an extension, or a function that returns one. A module that
/// cannot be imported still shows, as an extension that fails to load with the reason.
export async function load(module: ExtensionModule, generation = 0): Promise<FoundExtension> {
  const source: ExtensionSource = { kind: module.kind, path: module.entry, key: module.key, digest: module.digest };
  try {
    const imported = await importExtension(module.entry, module.scope, generation) as { default?: unknown };
    const value = typeof imported.default === 'function' ? await (imported.default as () => unknown)() : imported.default;
    const extension = value as Extension | undefined;
    if (!extension || typeof extension.name !== 'string' || typeof extension.setup !== 'function') {
      throw new Error('模块没有默认导出 {name, setup}');
    }
    return { extension, source };
  } catch (error) {
    const reason = errorText(error);
    return { extension: { name: module.key, setup: () => { throw new Error(reason); } }, source };
  }
}

export async function discover(directory: string, kind: 'built-in' | 'local'): Promise<FoundExtension[]> {
  const found: FoundExtension[] = [];
  for (const module of scan(directory, kind)) found.push(await load(module));
  return found;
}
