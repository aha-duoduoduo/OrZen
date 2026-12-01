// The app's identity (`Config/identity.xcconfig` in the repository): the names, folders, port
// and addresses the Host's defaults come from. A staged runtime carries its own copy beside
// `src/`, so a Host installed from one, here or on another machine, reads the same.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Identity {
  /// The Mac app's id.
  bundleId: string;
  /// The Host's app id on a Mac, its LaunchAgent's label and the keychain item of its owner token.
  hostId: string;
  /// The Host's folder in ~/Library/Application Support and ~/Library/Logs on a Mac.
  hostFolder: string;
  port: number;
  /// The push service's address, as `https://host`.
  pushService: string;
  urlScheme: string;
  /// The name Claude Code's requests carry with the quota fix on, and the fix's setting's name.
  claudeEntrypoint: string;
  claudeEntrypointLabel: string;
}

export const IDENTITY_FILE = 'identity.xcconfig';

/// `NAME = value` lines, with `//` comments and `$(NAME)` taking an earlier value.
export function parseIdentity(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    const match = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    values[match[1]!] = match[2]!.replace(/\$\(([A-Z0-9_]+)\)/g, (_, name: string) => values[name] ?? '');
  }
  return values;
}

/// The Host folder's own copy (a staged runtime); else the one in bin/, where source fetched from
/// another Host carries it, as a Host staging it with a stage-runtime.ts from before the identity
/// copies bin/ and not this file; else the repository's.
export function identityFile(hostDirectory: string): string {
  return [join(hostDirectory, IDENTITY_FILE), join(hostDirectory, 'bin', IDENTITY_FILE)].find(path => existsSync(path))
    ?? join(hostDirectory, '..', 'Config', IDENTITY_FILE);
}

export function loadIdentity(path: string): Identity {
  const values = parseIdentity(readFileSync(path, 'utf8'));
  const value = (name: string) => {
    const found = values[name]?.trim();
    if (!found) throw new Error(`${path} 缺少 ${name}`);
    return found;
  };
  return {
    bundleId: value('ORZEN_BUNDLE_ID'),
    hostId: value('ORZEN_HOST_ID'),
    hostFolder: value('ORZEN_HOST_FOLDER'),
    port: Number.parseInt(value('ORZEN_HOST_PORT'), 10),
    pushService: `https://${value('ORZEN_PUSH_HOST')}`,
    urlScheme: value('ORZEN_URL_SCHEME'),
    claudeEntrypoint: value('ORZEN_CLAUDE_ENTRYPOINT'),
    claudeEntrypointLabel: value('ORZEN_CLAUDE_ENTRYPOINT_LABEL')
  };
}

export const identity: Identity = loadIdentity(identityFile(join(dirname(fileURLToPath(import.meta.url)), '..')));
