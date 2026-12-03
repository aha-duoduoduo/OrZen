import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEEPSEEK_OFFICIAL = 'https://api.deepseek.com';

/// DeepSeek Harness's home: its settings, key, rules and sessions.
export function dshHome(environment: NodeJS.ProcessEnv): string {
  return environment.DSH_HOME || join(environment.HOME || homedir(), '.dsh');
}

/// The endpoint DeepSeek Harness sends its requests to, decided as it does (dsh 0.2.1-rc.2, read
/// 2026-12-04): `llm-deepseek`'s `baseURL` from the patches, the home's applied after the ACP
/// profile's, then `DEEPSEEK_BASE_URL` from the environment it starts in (no `.env` may set it),
/// then its public endpoint. Null when a patch names `llm-deepseek` in a form not read here.
export async function deepSeekBaseUrl(environment: NodeJS.ProcessEnv): Promise<string | null> {
  const home = dshHome(environment);
  for (const file of [join(home, 'cordis.patch.yml'), join(home, 'profiles', 'acp', 'cordis.patch.yml')]) {
    const found = patchBaseUrl(await readFile(file, 'utf8').catch(() => ''));
    if (found !== null) return found === undefined ? null : found;
  }
  return environment.DEEPSEEK_BASE_URL || DEEPSEEK_OFFICIAL;
}

/// `llm-deepseek`'s `baseURL` in a patch: null when the patch does not set it, undefined when it
/// names `llm-deepseek` in a form not read here.
export function patchBaseUrl(patch: string): string | null | undefined {
  if (!patch.includes('llm-deepseek')) return null;
  const block = patch.split(/\n(?=- )/).find(entry => /^- id:\s*["']?llm-deepseek["']?\s*$/m.test(entry));
  if (!block) return undefined;
  if (!block.includes('baseURL')) return null;
  return block.match(/^\s+baseURL:\s*["']?([^"'\s#]+)/m)?.[1];
}
