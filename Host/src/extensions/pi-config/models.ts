import { HostError } from '../../contracts/errors.ts';

/// A model as the Pi page shows it, without the rest of its entry.
export interface ModelSummary {
  id: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean;
  image: boolean;
}

/// What the Pi page changes of a model; a number left null takes Pi's default.
export interface ModelChanges {
  name?: string;
  contextWindow?: number | null;
  maxTokens?: number | null;
  reasoning?: boolean;
  image?: boolean;
}

/// A model a provider can be given: its entry as text, so it is written in the order it was made.
export interface OfferedModel extends ModelSummary {
  /// Pi's catalog knows it, so its window, thinking and images are filled in.
  known: boolean;
  entry: string;
}

/// Pi's public catalog, which Pi itself lays over the one it ships, every provider's models by id.
const CATALOG_URL = 'https://pi.dev/api/models';
/// As often as Pi refreshes it.
const CATALOG_FRESH_MS = 4 * 60 * 60_000;
const TIMEOUT_MS = 15_000;
/// The makers' own services, whose word on a model goes before a reseller's.
const MAKERS = ['anthropic', 'openai', 'google', 'deepseek', 'zai', 'moonshotai', 'xai', 'mistral', 'minimax', 'xiaomi', 'meta'];
/// What a model is wherever it is served.
const OWN_FIELDS = ['reasoning', 'input', 'contextWindow', 'maxTokens'];
/// What holds only for the protocol the catalog serves it by.
const PROTOCOL_FIELDS = ['thinkingLevelMap', 'compat'];

type Entry = Record<string, any>;
let catalog: { at: number; byId: Map<string, Entry[]>; providers: Set<string> } | null = null;

export function summary(entry: Entry): ModelSummary {
  return {
    id: String(entry.id), name: String(entry.name ?? entry.id),
    contextWindow: typeof entry.contextWindow === 'number' ? entry.contextWindow : null,
    maxTokens: typeof entry.maxTokens === 'number' ? entry.maxTokens : null,
    reasoning: entry.reasoning === true, image: Array.isArray(entry.input) && entry.input.includes('image')
  };
}

/// The entry with the changes made, each field where it was: a name the same as the ID, or a
/// number left empty, goes, for Pi to take its own.
export function changed(entry: Entry, changes: ModelChanges): Entry {
  const next = { ...entry };
  const set = (key: string, value: unknown) => { if (value === null || value === undefined) delete next[key]; else next[key] = value; };
  if (changes.name !== undefined) set('name', changes.name.trim() && changes.name.trim() !== entry.id ? changes.name.trim() : null);
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    const value = changes[key];
    if (value === undefined) continue;
    if (value !== null && (!Number.isInteger(value) || value <= 0)) throw new HostError('invalid', `${entry.id} 的${key === 'contextWindow' ? '上下文' : '最大输出'}要是正整数`);
    set(key, value);
  }
  if (changes.reasoning !== undefined) next.reasoning = changes.reasoning;
  if (changes.image !== undefined) next.input = changes.image ? ['text', 'image'] : ['text'];
  return next;
}

/// A provider's name as Pi can use it in `provider/model`, and not one of Pi's own providers,
/// whose built-in models the entry would then change.
export async function providerName(value: unknown): Promise<string> {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 40 || /[\s/\\]/.test(name) || name.startsWith('.')) throw new HostError('invalid', '名称不能为空、不超过 40 个字符，不能含空格、/ 或 \\');
  await catalogById();
  if (catalog?.providers.has(name)) throw new HostError('invalid', `${name} 是 Pi 自带的模型提供方，换一个名字`);
  return name;
}

/// The models the provider's service lists, or `id` alone, each as an entry made from Pi's catalog.
export async function offeredModels(provider: Entry, id?: string): Promise<{ models: OfferedModel[]; catalog: boolean }> {
  const [served, known] = await Promise.all([id ? [{ id } as { id: string; name?: string }] : servedModels(provider), catalogById()]);
  const models = served.map(model => offeredModel(model.id, model.name, provider, known?.get(model.id) ?? []));
  return { models: models.sort((a, b) => a.id.localeCompare(b.id)), catalog: known !== null };
}

/// The entry `id` gets from the catalog: what the model is, from its maker before a reseller; how
/// to think and what the API takes only from its maker, and only for the protocol it is reached by,
/// as a reseller's own service goes its own way.
export function offeredModel(id: string, servedName: string | undefined, provider: Entry, candidates: Entry[]): OfferedModel {
  const siblings: Entry[] = Array.isArray(provider.models) ? provider.models : [];
  // Another protocol a model of the provider already uses reaches models of that kind too.
  const protocols = new Set([provider.api, ...siblings.map(model => model.api)].filter(Boolean));
  const maker = (entry: Entry) => MAKERS.includes(entry.provider);
  const rank = (entry: Entry) => (maker(entry) ? MAKERS.indexOf(entry.provider) : 50) * 2 + (protocols.has(entry.api) ? 0 : 1);
  const best = [...candidates].sort((a, b) => rank(a) - rank(b))[0];
  if (!best) {
    const entry = { id, ...(servedName && servedName !== id ? { name: servedName } : {}) };
    return { ...summary(entry), known: false, entry: JSON.stringify(entry) };
  }
  const via = siblings.find(model => model.api && model.api !== provider.api && model.api === best.api);
  const sameProtocol = maker(best) && best.api === (via?.api ?? provider.api);
  const entry: Entry = { id, name: best.name ?? servedName ?? id };
  if (via) Object.assign(entry, { api: via.api }, via.baseUrl ? { baseUrl: via.baseUrl } : {});
  for (const field of [...OWN_FIELDS, ...(sameProtocol ? PROTOCOL_FIELDS : [])]) {
    if (best[field] !== undefined) entry[field] = best[field];
  }
  return { ...summary(entry), known: true, entry: JSON.stringify(entry) };
}

/// What the service says it has: `/models` as OpenAI's API has it, `/v1/models` as Anthropic's.
async function servedModels(provider: Entry): Promise<{ id: string; name?: string }[]> {
  const base = typeof provider.baseUrl === 'string' ? provider.baseUrl.replace(/\/+$/, '') : '';
  if (!base) throw new HostError('invalid', '这个模型提供方没有地址');
  const anthropic = provider.api === 'anthropic-messages';
  const url = anthropic ? `${base}/v1/models?limit=1000` : `${base}/models`;
  const key = resolved(provider.apiKey);
  const headers: Record<string, string> = { 'user-agent': 'orzen-host' };
  for (const [name, value] of Object.entries(provider.headers ?? {})) {
    const text = resolved(value);
    if (text) headers[name] = text;
  }
  if (key && anthropic) Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
  else if (key) headers.authorization = `Bearer ${key}`;
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new HostError('unsupported', `连不上 ${new URL(url).host}`);
  }
  if (!response.ok) throw new HostError('unsupported', `${new URL(url).host} 不给模型列表（${response.status}）`);
  const body = await response.json().catch(() => null) as { data?: unknown } | null;
  const listed = Array.isArray(body?.data) ? body.data as Entry[] : [];
  return listed.filter(model => typeof model?.id === 'string').map(model => ({
    id: model.id, ...(typeof model.display_name === 'string' ? { name: model.display_name } : {})
  }));
}

/// A key or header as Pi reads it: `$NAME` from the environment, otherwise as written.
function resolved(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return value.startsWith('$') ? process.env[value.slice(1)] ?? null : value;
}

/// Every chat model in Pi's catalog by id, null when it cannot be reached and none was read before.
/// `PI_OFFLINE`, which keeps Pi itself from fetching it, keeps this from it too.
async function catalogById(): Promise<Map<string, Entry[]> | null> {
  if (catalog && Date.now() - catalog.at < CATALOG_FRESH_MS) return catalog.byId;
  if (process.env.PI_OFFLINE) return catalog?.byId ?? null;
  try {
    const response = await fetch(CATALOG_URL, { headers: { 'user-agent': 'orzen-host' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(String(response.status));
    const byId = new Map<string, Entry[]>();
    const all = await response.json() as Record<string, Record<string, Entry>>;
    for (const [provider, models] of Object.entries(all)) {
      for (const model of Object.values(models ?? {})) {
        if (typeof model?.id !== 'string' || (model.type && model.type !== 'chat')) continue;
        byId.set(model.id, [...(byId.get(model.id) ?? []), { ...model, provider }]);
      }
    }
    catalog = { at: Date.now(), byId, providers: new Set(Object.keys(all)) };
    return byId;
  } catch {
    return catalog?.byId ?? null;
  }
}
