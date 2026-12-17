export type TemplateMode = 'append' | 'replace';

export interface ModelTemplate {
  agent: string;
  name: string;
  mode: TemplateMode;
  content: string;
  models: string[];
  updatedAt: string;
}

export interface PromptLayers {
  version: { at: string; by: string };
  rules: Record<string, string>;
  harness: Record<string, string>;
  templates: ModelTemplate[];
}

export const UNCHANGED = '1970-01-01T00:00:00.000Z';

export function emptyLayers(by: string): PromptLayers {
  return { version: { at: UNCHANGED, by }, rules: {}, harness: {}, templates: [] };
}

export function later(a: PromptLayers, b: PromptLayers): boolean {
  return a.version.at > b.version.at || (a.version.at === b.version.at && a.version.by > b.version.by);
}

export function meet(a: PromptLayers, b: PromptLayers): PromptLayers {
  if (a.version.at !== UNCHANGED || b.version.at !== UNCHANGED) return later(a, b) ? a : b;
  const templates = new Map<string, ModelTemplate>();
  for (const template of [...a.templates, ...b.templates]) {
    const key = `${template.agent}\n${template.name}`;
    const kept = templates.get(key);
    if (!kept || template.updatedAt > kept.updatedAt) templates.set(key, template);
  }
  return {
    version: later(a, b) ? a.version : b.version,
    rules: { ...b.rules, ...a.rules }, harness: { ...b.harness, ...a.harness },
    templates: [...templates.values()].sort((x, y) => `${x.agent}${x.name}`.localeCompare(`${y.agent}${y.name}`))
  };
}

export function sameLayers(a: PromptLayers, b: PromptLayers): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function templatesFor(layers: PromptLayers, agent: string, model: string | null): ModelTemplate[] {
  return model ? layers.templates.filter(template => template.agent === agent && template.models.includes(model)) : [];
}
