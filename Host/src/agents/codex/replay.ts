import type { ContextLimit, HistoryEntry } from '../../contracts/agents.ts';
import { apiName, failedOutput } from '../replay.ts';

/// History as the raw Responses items `thread/inject_items` takes.
export function codexItems(entries: HistoryEntry[]): Record<string, unknown>[] {
  return entries.flatMap((entry): Record<string, unknown>[] => {
    switch (entry.type) {
      case 'user': return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: entry.text }] }];
      case 'assistant': return [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: entry.text }] }];
      case 'tool': {
        const callId = `call_${apiName(entry.id)}`;
        return [
          { type: 'function_call', name: entry.kind === 'command' ? 'shell' : apiName(entry.name), call_id: callId, arguments: JSON.stringify(entry.input ?? {}) },
          { type: 'function_call_output', call_id: callId, output: failedOutput(entry.output, entry.failed) }
        ];
      }
    }
  });
}

/// Where Codex compacts when nothing sets it, and as high as a setting may put it: of the model's
/// whole window, not of the share it reports (0.166.0, `auto_compact_token_limit`).
const COMPACT_SHARE = 0.9;

interface CachedModel {
  slug?: string;
  context_window?: number | null;
  effective_context_window_percent?: number | null;
  auto_compact_token_limit?: number | null;
}

/// The model's limits: `config.toml` first, then the catalog Codex fetched for this machine, which
/// the App Server's model list leaves out. The window is what Codex reports to a running thread,
/// the share of it it takes off; it compacts at 90% of the whole window, or lower where set.
export function codexContextLimit(config: Record<string, unknown>, cached: CachedModel | undefined): ContextLimit | null {
  const number = (value: unknown) => (typeof value === 'number' && value > 0 ? value : null);
  const whole = number(config.model_context_window) ?? number(cached?.context_window);
  if (!whole) return null;
  const window = number(config.model_context_window) ?? Math.floor(whole * (number(cached?.effective_context_window_percent) ?? 100) / 100);
  const ceiling = Math.floor(whole * COMPACT_SHARE);
  const set = number(config.model_auto_compact_token_limit) ?? number(cached?.auto_compact_token_limit);
  return { window, compactAt: Math.min(set ?? ceiling, ceiling) };
}
