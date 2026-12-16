import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { UsageLimits, UsageWindow } from '../../contracts/agents.ts';

/// OpenCode Go's usage endpoint (opencode.ai/docs/go, "Usage"): one meter for each of its limits,
/// asked with the key OpenCode uses for Go.
const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const REQUEST_MS = 10_000;
const METERS: Record<string, { label: string; minutes: number }> = {
  rolling: { label: '5 小时', minutes: 300 },
  weekly: { label: '每周', minutes: 10_080 },
  monthly: { label: '每月', minutes: 43_200 }
};
/// Its providers that take the account's key, Go's first.
const PROVIDERS = ['opencode-go', 'opencode'];

/// The subscription's limits, read now; null when OpenCode has no key for Go here or the account
/// has no Go subscription.
export async function openCodeLimits(environment: NodeJS.ProcessEnv): Promise<UsageLimits | null> {
  const key = await openCodeKey(environment);
  if (!key) return null;
  const response = await fetch(USAGE_URL, { headers: { authorization: `Bearer ${key}`, 'user-agent': 'orzen-host' }, signal: AbortSignal.timeout(REQUEST_MS) });
  // 401 without a valid key, 403 without a Go subscription.
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error(`OpenCode 用量读取失败：HTTP ${response.status}`);
  return parseOpenCodeUsage(await response.json(), new Date());
}

export function parseOpenCodeUsage(body: unknown, now: Date): UsageLimits | null {
  const usage = (body as { usage?: Record<string, any> } | null)?.usage;
  if (!usage) return null;
  const windows: UsageWindow[] = Object.entries(METERS).flatMap(([id, meter]) => {
    const read = usage[id];
    if (typeof read?.percent !== 'number') return [];
    const usedPercent = read.status === 'rate-limited' ? 100 : read.percent;
    return [{ id, label: meter.label, usedPercent, resetsAt: typeof read.resetsAt === 'string' ? read.resetsAt : null, windowMinutes: meter.minutes }];
  });
  return windows.length ? { plan: 'Go', windows, checkedAt: now.toISOString() } : null;
}

/// The key OpenCode signed in with, where it keeps it (`$XDG_DATA_HOME/opencode/auth.json`, else
/// `~/.local/share/opencode/auth.json`; OpenCode 2 in its database there), else the one its
/// environment gives it.
export async function openCodeKey(environment: NodeJS.ProcessEnv): Promise<string | null> {
  const folder = join(environment.XDG_DATA_HOME || join(environment.HOME || homedir(), '.local', 'share'), 'opencode');
  const saved = readAuthFile(await readFile(join(folder, 'auth.json'), 'utf8').catch(() => ''));
  for (const provider of PROVIDERS) {
    const entry = saved[provider];
    const key = entry?.type === 'api' ? entry.key : entry?.type === 'oauth' ? entry.access : entry?.type === 'wellknown' ? entry.token : null;
    if (typeof key === 'string' && key) return key;
  }
  return databaseKey(join(folder, 'opencode.db')) ?? (environment.OPENCODE_API_KEY || null);
}

function readAuthFile(text: string): Record<string, Record<string, unknown>> {
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Record<string, unknown>> : {};
  } catch {
    return {};
  }
}

/// OpenCode 2's sign-ins with its own command (2.4.5, 2026-12-07): a `credential` row each, the one
/// in use active, its value `{"type": "key", "key": …}`. OpenCode 1's database has no such table.
function databaseKey(path: string): string | null {
  if (!existsSync(path)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 2_000 });
    const read = db.prepare('SELECT value FROM credential WHERE integration_id = ? AND active = 1 ORDER BY time_updated DESC LIMIT 1');
    for (const provider of PROVIDERS) {
      const row = read.get(provider) as { value?: string } | undefined;
      const value = row?.value ? JSON.parse(row.value) as { type?: string; key?: unknown } : null;
      if (value?.type === 'key' && typeof value.key === 'string' && value.key) return value.key;
    }
    return null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
