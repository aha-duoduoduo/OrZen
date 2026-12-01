import { homedir } from 'node:os';
import { join } from 'node:path';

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
