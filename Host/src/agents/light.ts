// Which of an agent's models is its quick, cheap one (`AgentModel.light`), by the tier names the
// providers give them: Claude's haiku, Codex's luna (sol, astra, terra above it on 2026-12-04),
// Gemini's and DeepSeek's flash, OpenAI's mini and nano. Every adapter marks it by this one rule.
const LIGHT = /(?:^|[^a-z])(haiku|luna|flash|mini|nano)(?:$|[^a-z])/i;

/// The light model among `models`: of those named for a light tier, the newest by the version in
/// its name (Haiku 5.5 over Haiku 4.5, gpt-6-luna over gpt-5.6-luna), the first listed on a tie;
/// undefined when none is.
export function lightModel<T extends { id: string; name?: string }>(models: readonly T[]): T | undefined {
  let best: { model: T; version: number[] } | undefined;
  for (const model of models) {
    if (!LIGHT.test(model.id) && !LIGHT.test(model.name ?? '')) continue;
    const version = versionOf(model.name ?? '') ?? versionOf(model.id) ?? [];
    if (!best || newer(version, best.version)) best = { model, version };
  }
  return best?.model;
}

/// The first dotted number, as in "GPT-5.6 Luna" or "deepseek-v4.1-flash"; undefined for none.
function versionOf(text: string): number[] | undefined {
  return text.match(/\d+(?:\.\d+)*/)?.[0].split('.').map(Number);
}

function newer(version: number[], than: number[]): boolean {
  for (let index = 0; index < Math.max(version.length, than.length); index++) {
    const difference = (version[index] ?? 0) - (than[index] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}
