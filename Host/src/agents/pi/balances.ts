import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageLimits } from '../../contracts/agents.ts';

/// new-api and One API count quota in units of 1/500,000 US dollar by default.
const QUOTA_PER_USD = 500_000;

/// The balance of each provider in Pi's `models.json` whose gateway reports one, through the
/// `/api/usage/token` endpoint new-api and One API have. Providers without it are left out.
export async function piBalances(agentDirectory: string, environment: NodeJS.ProcessEnv): Promise<NonNullable<UsageLimits['balances']>> {
  const config = JSON.parse(await readFile(join(agentDirectory, 'models.json'), 'utf8').catch(() => '{}')) as { providers?: Record<string, Record<string, any>> };
  const balances = await Promise.all(Object.entries(config.providers ?? {}).map(async ([id, provider]) => {
    const key = typeof provider.apiKey === 'string' ? environment[provider.apiKey] ?? provider.apiKey : null;
    if (!key || typeof provider.baseUrl !== 'string') return [];
    const origin = provider.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    try {
      const response = await fetch(`${origin}/api/usage/token`, {
        headers: { authorization: `Bearer ${key}`, 'user-agent': 'orzen-host' }, signal: AbortSignal.timeout(10_000)
      });
      const body = await response.json() as { data?: Record<string, any> };
      const data = response.ok ? body.data : undefined;
      if (!data || typeof data.total_used !== 'number') return [];
      return [{
        id, label: data.name ? `${id}（${data.name}）` : id, used: data.total_used / QUOTA_PER_USD,
        remaining: data.unlimited_quota ? null : Math.max(0, Number(data.total_available ?? 0)) / QUOTA_PER_USD, unit: 'USD' as const,
        expiresAt: typeof data.expires_at === 'number' && data.expires_at > 0 ? new Date(data.expires_at * 1000).toISOString() : null
      }];
    } catch {
      return [];
    }
  }));
  return balances.flat();
}
