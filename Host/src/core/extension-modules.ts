import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Loads an extension's modules again while the Host runs. Node keeps every module it imported by
// its URL, so a module loaded again gets a URL of its own: its generation in the query. A resolve
// hook passes the query on to what the module imports from its own folder, so an edited helper
// loads again with it, and sends what an extension of another version of the Host imports from
// that version's kernel (`contracts/`) to the kernel that runs: classes such as HostError stay one
// class, and the kernel is the same code whenever extensions are swapped (see `sameKernel`). Code
// that version's extensions share, in a folder of its `extensions/` that is no extension, loads
// with the generation too, so what it imports from the kernel goes to the one that runs as well.

const GENERATION = 'orzen-generation';
const SCOPE = 'orzen-scope';
/// The running kernel's source folder. Paths are compared as Node resolves modules: real ones,
/// with links followed.
const KERNEL = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
/// Other versions' source folders whose extensions run on this kernel.
const borrowed = new Set<string>();
let hooked = false;

/// Imports an extension's entry. Generation 0 is a plain import, as at start; a later one loads
/// the entry and the files of its `scope` (its folder, or the file itself) anew.
export async function importExtension(entry: string, scope: string, generation: number): Promise<unknown> {
  if (generation === 0) return import(pathToFileURL(entry).href);
  hook();
  const real = realpathSync(scope);
  return import(fresh(realpathSync(entry), scope.endsWith(sep) ? real + sep : real, String(generation)));
}

/// Lets extensions of another version, in the source folder `source`, use this kernel.
export function runOnThisKernel(source: string): void {
  borrowed.add(realpathSync(source) + sep);
}

/// A fingerprint of an extension's files: its folder's, without dependencies and hidden files, or
/// the one file's.
export function digest(scope: string): string {
  const hash = createHash('sha256');
  const add = (path: string) => {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (!name.startsWith('.') && name !== 'node_modules') add(join(path, name));
      }
      return;
    }
    hash.update(relative(scope, path)).update('\0').update(readFileSync(path)).update('\0');
  };
  add(scope);
  return hash.digest('base64url');
}

function fresh(path: string, scope: string, generation: string): string {
  const url = pathToFileURL(path);
  url.searchParams.set(GENERATION, generation);
  url.searchParams.set(SCOPE, scope);
  return url.href;
}

function hook(): void {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const parent = context.parentURL?.startsWith('file:') ? new URL(context.parentURL) : null;
      const generation = parent?.searchParams.get(GENERATION);
      const scope = parent?.searchParams.get(SCOPE);
      if (!generation || !scope || !resolved.url.startsWith('file:')) return resolved;
      const path = fileURLToPath(resolved.url);
      if (path.startsWith(scope) && !path.includes(`${sep}node_modules${sep}`)) return { ...resolved, url: fresh(path, scope, generation) };
      for (const source of borrowed) {
        if (!path.startsWith(source)) continue;
        const extensions = join(source, 'extensions') + sep;
        if (!path.startsWith(extensions)) return { ...resolved, url: pathToFileURL(join(KERNEL, path.slice(source.length))).href };
        if (!path.includes(`${sep}node_modules${sep}`)) {
          const folder = path.slice(extensions.length).split(sep)[0]!;
          return { ...resolved, url: fresh(path, join(extensions, folder) + sep, generation) };
        }
      }
      return resolved;
    }
  });
}
