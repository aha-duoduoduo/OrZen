import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/// Skills in this folder apply to every agent that follows the convention.
export function sharedSkillFolder(environment: NodeJS.ProcessEnv): string {
  return join(environment.HOME || homedir(), '.agents', 'skills');
}

/// An entry without the fields the common form covers: what only this agent has, kept when it is replaced.
export function ownFields(entry: unknown, common: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries((entry ?? {}) as Record<string, unknown>).filter(([key]) => !common.includes(key)));
}

/// Only the fields with something in them.
export function filled(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) =>
    value !== undefined && !(Array.isArray(value) && !value.length) && !(typeof value === 'object' && value !== null && !Object.keys(value).length)));
}

/// A configuration file replaced whole, at once, with the access it had; a new one is its owner's
/// alone, as it may hold keys.
export function writeKept(path: string, text: string): void {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomBytes(4).toString('hex')}`;
  writeFileSync(temporary, text, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
}
