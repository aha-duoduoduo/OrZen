import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageBalance } from '../contracts/agents.ts';

/// new-api and One API count quota in units of 1/500,000 US dollar by default.
const QUOTA_PER_USD = 500_000;
const REQUEST_MS = 10_000;

/// The balance of each provider in Pi's `models.json` whose gateway reports one. Providers without
/// it are left out.
export async function piBalances(agentDirectory: string, environment: NodeJS.ProcessEnv): Promise<UsageBalance[]> {
  const config = JSON.parse(await readFile(join(agentDirectory, 'models.json'), 'utf8').catch(() => '{}')) as { providers?: Record<string, Record<string, any>> };
  const balances = await Promise.all(Object.entries(config.providers ?? {}).map(async ([id, provider]) => {
    const key = typeof provider.apiKey === 'string' ? environment[provider.apiKey] ?? provider.apiKey : null;
    if (!key || typeof provider.baseUrl !== 'string') return null;
    return gatewayBalance(id, provider.baseUrl, key);
  }));
  return balances.filter(balance => balance !== null);
}

/// A key's balance on a gateway, through the `/api/usage/token` endpoint new-api and One API have;
/// null when the gateway has none.
export async function gatewayBalance(id: string, baseUrl: string, key: string): Promise<UsageBalance | null> {
  const origin = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const response = await fetch(`${origin}/api/usage/token`, {
      headers: { authorization: `Bearer ${key}`, 'user-agent': 'orzen-host' }, signal: AbortSignal.timeout(REQUEST_MS)
    });
    const body = await response.json() as { data?: Record<string, any> };
    const data = response.ok ? body.data : undefined;
    if (!data || typeof data.total_used !== 'number') return null;
    return {
      id, label: data.name ? `${id}（${data.name}）` : id, used: data.total_used / QUOTA_PER_USD,
      remaining: data.unlimited_quota ? null : Math.max(0, Number(data.total_available ?? 0)) / QUOTA_PER_USD, unit: 'USD',
      expiresAt: typeof data.expires_at === 'number' && data.expires_at > 0 ? new Date(data.expires_at * 1000).toISOString() : null
    };
  } catch {
    return null;
  }
}
