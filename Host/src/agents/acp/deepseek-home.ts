import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

export const DEEPSEEK_OFFICIAL = 'https://api.deepseek.com';

/// DeepSeek Harness's home: its settings, key, rules and sessions.
export function dshHome(environment: NodeJS.ProcessEnv): string {
  return environment.DSH_HOME || join(environment.HOME || homedir(), '.dsh');
}

/// The endpoint DeepSeek Harness sends its requests to, decided as it does (dsh 0.2.1-rc.2, read
/// 2026-12-04): `llm-deepseek`'s `baseURL` from the patches, the home's applied after the ACP
/// profile's, then `DEEPSEEK_BASE_URL` from the environment it starts in (no `.env` may set it),
/// then its public endpoint. Null when a patch cannot be read or parsed, or names `llm-deepseek` in
/// a form not read here.
export async function deepSeekBaseUrl(environment: NodeJS.ProcessEnv): Promise<string | null> {
  const home = dshHome(environment);
  for (const file of [join(home, 'cordis.patch.yml'), join(home, 'profiles', 'acp', 'cordis.patch.yml')]) {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
    const found = patchBaseUrl(text);
    if (found !== null) return found === undefined ? null : found;
  }
  return environment.DEEPSEEK_BASE_URL || DEEPSEEK_OFFICIAL;
}

/// `llm-deepseek`'s `baseURL` in a patch, the last row that sets it: null when the patch does not
/// set it, undefined when the patch cannot be parsed, is not a list, names `llm-deepseek` in a form
/// not read here, or sets `baseURL` to something other than a URL.
export function patchBaseUrl(patch: string): string | null | undefined {
  if (!patch.trim()) return null;
  const doc = parseDocument(patch);
  if (doc.errors.length) return undefined;
  const rows: unknown = doc.toJS();
  if (rows === null || rows === undefined) return null;
  if (!Array.isArray(rows)) return undefined;
  let url: string | null = null;
  for (const row of rows) {
    if (row && typeof row === 'object' && !Array.isArray(row) && (row as Record<string, unknown>).id === 'llm-deepseek') {
      const record = row as Record<string, unknown>;
      if (Object.entries(record).some(([key, value]) => key !== 'id' && key !== 'config' && (key === 'baseURL' || mentions(value, 'baseURL')))) return undefined;
      if (record.config === undefined) continue;
      if (!record.config || typeof record.config !== 'object' || Array.isArray(record.config)) return undefined;
      if ('baseURL' in record.config) {
        const value = (record.config as Record<string, unknown>).baseURL;
        if (typeof value !== 'string' || !URL.canParse(value.trim())) return undefined;
        url = value.trim();
      }
      continue;
    }
    if (mentions(row, 'llm-deepseek')) return undefined;
  }
  return url;
}

function mentions(value: unknown, target: string): boolean {
  if (value === target) return true;
  if (Array.isArray(value)) return value.some(entry => mentions(entry, target));
  if (value && typeof value === 'object') return Object.entries(value).some(([key, entry]) => key === target || mentions(entry, target));
  return false;
}
