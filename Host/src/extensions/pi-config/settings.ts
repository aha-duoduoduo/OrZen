import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostError } from '../../contracts/errors.ts';
import { replaceFile } from '../shared/files.ts';

/// A JSON file of Pi's as an object; none yet is empty.
export function readJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  } catch {
    throw new HostError('invalid', `${path} 不是有效的 JSON`);
  }
}

/// The model Pi starts with, in its `settings.json`, as choosing one in its terminal writes it.
export async function setDefaultModel(folder: string, provider: string, model: string): Promise<void> {
  await write(folder, { ...read(folder), defaultProvider: provider, defaultModel: model });
}

/// Where Pi's settings name the provider's models (`provider/model`), the provider's new name: the
/// default, the models it cycles through, and what is set by model.
export async function renameInSettings(folder: string, from: string, to: string): Promise<void> {
  const settings = read(folder);
  const renamed = (model: string) => model.startsWith(`${from}/`) ? `${to}/${model.slice(from.length + 1)}` : model;
  const keys = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [renamed(key), entry])) : value;
  const next = { ...settings };
  if (next.defaultProvider === from) next.defaultProvider = to;
  if (Array.isArray(next.enabledModels)) next.enabledModels = next.enabledModels.map((model: unknown) => typeof model === 'string' ? renamed(model) : model);
  if (next.modelThinkingLevels) next.modelThinkingLevels = keys(next.modelThinkingLevels);
  if (next.compaction?.modelOverrides) next.compaction = { ...next.compaction, modelOverrides: keys(next.compaction.modelOverrides) };
  if (JSON.stringify(next) !== JSON.stringify(settings)) await write(folder, next);
}

function read(folder: string): Record<string, any> {
  return readJson(join(folder, 'settings.json'));
}

async function write(folder: string, settings: Record<string, unknown>): Promise<void> {
  await replaceFile(join(folder, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
}
