import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageBalance, UsageLimits } from '../../contracts/agents.ts';
import { gatewayBalance } from '../balances.ts';
import { DEEPSEEK_OFFICIAL, deepSeekBaseUrl, dshHome } from './deepseek-home.ts';

const REQUEST_MS = 10_000;

/// What is left on the key DeepSeek Harness uses: DeepSeek's own balance (`/user/balance`) on its
/// official endpoint, or the gateway's for the key when it is pointed elsewhere. Its key is
/// `DEEPSEEK_API_KEY`, from the environment or `$DSH_HOME/.env`. The key goes only to the endpoint
/// DeepSeek Harness itself uses; when that is not known, nothing is asked.
export async function deepSeekLimits(environment: NodeJS.ProcessEnv): Promise<UsageLimits | null> {
  const key = environment.DEEPSEEK_API_KEY || envValue(await readFile(join(dshHome(environment), '.env'), 'utf8').catch(() => ''), 'DEEPSEEK_API_KEY');
  const baseUrl = key ? await deepSeekBaseUrl(environment) : null;
  if (!key || !baseUrl) return null;
  const balances = new URL(baseUrl).host === new URL(DEEPSEEK_OFFICIAL).host ? await officialBalances(key) : [await gatewayBalance('deepseek', baseUrl, key)].filter(found => found !== null);
  return balances.length ? { plan: null, windows: [], balances, checkedAt: new Date().toISOString() } : null;
}

async function officialBalances(key: string): Promise<UsageBalance[]> {
  const response = await fetch(`${DEEPSEEK_OFFICIAL}/user/balance`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(REQUEST_MS) });
  if (!response.ok) return [];
  const body = await response.json() as { balance_infos?: { currency?: string; total_balance?: string }[] };
  return (body.balance_infos ?? []).map(info => ({
    id: `deepseek-${info.currency ?? ''}`, label: 'DeepSeek', used: null, remaining: Number(info.total_balance ?? 0), unit: info.currency ?? 'CNY', expiresAt: null
  }));
}

function envValue(text: string, name: string): string | null {
  const line = text.split('\n').find(entry => entry.trim().startsWith(`${name}=`));
  return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') || null : null;
}
