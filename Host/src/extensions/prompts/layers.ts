// What the user writes for the agents' prompts, the same on every machine (docs/prompts.md):
// each agent's global rules file, what is added for an agent, and what is added for some models.

export type TemplateMode = 'append' | 'replace';

export interface ModelTemplate {
  agent: string;
  name: string;
  /// `replace` stands in for the global rules file, which only Pi lets be done for a model.
  mode: TemplateMode;
  content: string;
  /// The agent's models, by the ids it lists them by.
  models: string[];
  updatedAt: string;
}

export interface PromptLayers {
  /// When it last changed, and on which machine: when machines meet, the later one is kept.
  version: { at: string; by: string };
  /// Each agent's global rules file, written to every machine that runs the agent; an agent not
  /// here keeps whatever file it has.
  rules: Record<string, string>;
  /// What the user adds to each agent's system prompt, after what OrZen adds.
  harness: Record<string, string>;
  templates: ModelTemplate[];
}

/// The version of layers no one has changed yet, taken from what a machine had (Pi's templates):
/// any change is later, and two such meeting are put together.
export const UNCHANGED = '1970-01-01T00:00:00.000Z';

export function emptyLayers(by: string): PromptLayers {
  return { version: { at: UNCHANGED, by }, rules: {}, harness: {}, templates: [] };
}

/// Whether `a` is later than `b`: by time, then by machine, so every machine picks the same.
export function later(a: PromptLayers, b: PromptLayers): boolean {
  return a.version.at > b.version.at || (a.version.at === b.version.at && a.version.by > b.version.by);
}

/// What two machines keep when they meet: the later; two that no one changed yet together, a
/// template on both the one changed last.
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

/// The templates an agent's model gets, in the order kept.
export function templatesFor(layers: PromptLayers, agent: string, model: string | null): ModelTemplate[] {
  return model ? layers.templates.filter(template => template.agent === agent && template.models.includes(model)) : [];
}
