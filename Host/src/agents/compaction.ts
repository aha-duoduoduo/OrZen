import type { SettingSpec } from '../contracts/extensions.ts';
import { COORDINATOR_COMPACT_OPTION } from '../contracts/agents.ts';

/// The option of each agent that can be told where to compact: where a project's coordinator,
/// which runs for days, compacts. Its context stays far below the model's window, so each turn
/// reads much less again (docs/compaction.md).
export function coordinatorCompactionOption(): SettingSpec {
  return {
    key: COORDINATOR_COMPACT_OPTION, label: '协调者的压缩点', type: 'choice', default: '250000',
    description: '只对项目的协调者生效；成员和其他对话按 Agent 自己的设置',
    choices: [
      { value: '0', label: '不提前' },
      ...[150_000, 200_000, 250_000, 300_000, 400_000, 500_000].map(tokens => ({ value: String(tokens), label: `${tokens / 10_000} 万` }))
    ]
  };
}

/// Claude Code's window for compacting at `compactAt`: it compacts 33,000 below the window it is
/// given (20,000 kept for the answer, 13,000 to spare; 2.1.318), and takes 100,000 at least.
export function claudeCompactWindow(compactAt: number): number {
  return Math.max(100_000, compactAt + 33_000);
}

/// Claude Code's prompt cache lives an hour from its last use: OrZen's SDK sessions write only
/// one-hour entries, and the next turn reads them up to 59 minutes idle and not from 61 (this Mac's
/// records, 2026-11). The Host compacts at nine tenths of it, as Claude Code itself does only in
/// its own interface.
export const CLAUDE_IDLE_COMPACTION = { afterMs: 54 * 60_000 };

/// Codex: OpenAI promises GPT-5.6 and later 30 minutes, but on this Mac's records the cache was
/// still read after 2 to 6 hours and first lapsed at about 3. At two and a half hours a member that
/// stopped for a build or an answer goes on with its context, and Codex charges nothing more to
/// write the cache again should it have lapsed (2026-11-27).
export const CODEX_IDLE_COMPACTION = { afterMs: 150 * 60_000 };
