import type { SettingSpec } from '../contracts/extensions.ts';
import { HostError } from '../contracts/errors.ts';

// Settings as extensions and adapters declare them (`SettingSpec`): the saved values over the
// declared defaults, shown to the apps and checked when they change.

/// The values in use: the saved ones over the declared defaults.
export function settingValues(specs: SettingSpec[], saved: Record<string, unknown>): Record<string, unknown> {
  return { ...Object.fromEntries(specs.map(spec => [spec.key, spec.default ?? null])), ...saved };
}

/// The declared settings with their values, for the apps; a secret only says whether it is set.
export function describeSettings(specs: SettingSpec[], saved: Record<string, unknown>): (SettingSpec & { value: unknown })[] {
  const values = settingValues(specs, saved);
  return specs.map(spec => ({ ...spec, value: spec.type === 'secret' ? Boolean(saved[spec.key]) : values[spec.key] }));
}

/// The saved values with `changes` made, each checked against its declaration; null resets one.
export function changedSettings(specs: SettingSpec[], saved: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  const next = { ...saved };
  for (const [key, value] of Object.entries(changes)) {
    const spec = specs.find(entry => entry.key === key);
    if (!spec) throw new HostError('invalid', `没有设置 ${key}`);
    if (value === null) delete next[key];
    else if (valid(spec, value)) next[key] = value;
    else throw new HostError('invalid', `设置 ${spec.label} 的值不对`);
  }
  return next;
}

function valid(spec: SettingSpec, value: unknown): boolean {
  switch (spec.type) {
    case 'text': case 'secret': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'choice': return (spec.choices ?? []).some(choice => choice.value === value);
    case 'list': return Array.isArray(value) && value.every(entry => typeof entry === 'string');
    case 'json': return true;
    case 'models': return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(validModel);
  }
}

function validModel(value: unknown): boolean {
  const chosen = value as { agent?: unknown; model?: unknown } | null;
  return typeof chosen === 'object' && chosen !== null && typeof chosen.agent === 'string' && chosen.agent !== ''
    && (chosen.model === null || typeof chosen.model === 'string');
}
