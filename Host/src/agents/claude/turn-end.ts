import type { ModelUsage as SdkModelUsage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Failure, ModelUsage, TurnStatus } from '../../contracts/records.ts';

// How a turn ended, from Claude Code's result: completed, stopped or failed with what kind of
// failure, and what it used, from the session's running totals.

export interface ResultContext {
  /// The user stopped the turn.
  interrupted: boolean;
  /// A message joined the running turn; the segment before it ends with an aborted result.
  steered: boolean;
  /// The last top-level assistant message's API error, and what it said.
  assistantError: string | null;
  assistantErrorText?: string | null;
  usageLimit: { resetAt: string | null } | null;
  /// The turn was a compaction command and the compaction failed, with Claude Code's words.
  compactionError?: string | null;
}

export interface TurnEnd {
  status: Extract<TurnStatus, 'completed' | 'interrupted' | 'failed'>;
  failure: Failure | null;
}

/// What a result message means for the running turn. `null`: it ends a segment that a steering
/// message replaced, and the turn goes on.
export function turnEnd(result: SDKResultMessage, context: ResultContext): TurnEnd | null {
  const aborted = result.terminal_reason === 'aborted_streaming' || result.terminal_reason === 'aborted_tools';
  if (aborted && context.steered && !context.interrupted) return null;
  if (context.interrupted || aborted) return { status: 'interrupted', failure: null };
  if (context.compactionError) return { status: 'failed', failure: { class: 'provider', message: context.compactionError, code: 'compaction_failed' } };
  const errors = result.subtype === 'success' ? '' : result.errors.join('\n');
  if (result.subtype === 'success' && !result.is_error && !terminalReasonText(result.terminal_reason)) {
    return { status: 'completed', failure: null };
  }
  if (/interrupt/i.test(errors)) return { status: 'interrupted', failure: null };
  // Claude Code's own words about an API error say more than the general reason.
  const message = context.assistantErrorText
    ?? terminalReasonText(result.terminal_reason)
    ?? (result.subtype === 'success' ? result.result : errors)
    ?? '';
  return { status: 'failed', failure: classify(result, context, message || resultSubtypeText(result.subtype)) };
}

function classify(result: SDKResultMessage, context: ResultContext, message: string): Failure {
  if ((result as { startup_failure_reason?: string }).startup_failure_reason === 'resume_target_not_found' || sessionGone(message)) {
    return { class: 'session', message, code: 'resume_target_not_found' };
  }
  const code = context.assistantError ?? result.terminal_reason ?? result.subtype;
  if (result.terminal_reason === 'prompt_too_long' || result.terminal_reason === 'blocking_limit') {
    return { class: 'context_full', message, code };
  }
  if (context.assistantError || context.usageLimit) return apiFailure(code, message, context.usageLimit);
  return { class: result.terminal_reason ? 'provider' : 'unknown', message, code };
}

/// Claude Code found no record of the session to resume: it deletes records left untouched for
/// `cleanupPeriodDays` (30 by default). 2.1.340 says so in the result's `startup_failure_reason`
/// (not yet in the SDK's types), earlier ones only in these words, as the error the SDK throws.
export function sessionGone(message: string): boolean {
  return /No conversation found with session ID/.test(message);
}

/// A turn an API error ended, from the error Claude Code names (`rate_limit`, `server_error`) and
/// what it said about it.
export function apiFailure(error: string, message: string, usageLimit: { resetAt: string | null } | null = null): Failure {
  if (usageLimit || error === 'rate_limit') return { class: 'usage_limit', message, code: error, resetAt: usageLimit?.resetAt ?? null };
  if (AUTH_ERRORS.has(error)) return { class: 'auth', message, code: error };
  if (error === 'billing_error') return { class: 'usage_limit', message, code: error, resetAt: null };
  if (error === 'model_not_found') return { class: 'model', message, code: error };
  return { class: 'provider', message, code: error };
}

const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'cloud_credential_error']);

export type UsageTotals = Record<string, SdkModelUsage>;

/// One turn's usage from the session's running totals: `modelUsage` counts every model call of
/// the session (main loop, subagents, compaction), so the turn's part is the change since the
/// last turn. A total that went down was reset (`/clear`), so it counts from zero. `requests` are
/// the turn's model calls by model, as its messages showed them.
export function turnUsage(totals: UsageTotals, baseline: UsageTotals, requests: ReadonlyMap<string, number> = new Map()): ModelUsage[] {
  const usage: ModelUsage[] = [];
  for (const [model, current] of Object.entries(totals)) {
    let previous = baseline[model];
    if (previous && (current.inputTokens < previous.inputTokens || current.outputTokens < previous.outputTokens)) previous = undefined;
    const delta = (key: 'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'costUSD') =>
      Math.max(0, (current[key] ?? 0) - (previous?.[key] ?? 0));
    const entry: ModelUsage = {
      model,
      inputTokens: delta('inputTokens'),
      outputTokens: delta('outputTokens'),
      cacheReadTokens: delta('cacheReadInputTokens'),
      cacheWriteTokens: delta('cacheCreationInputTokens'),
      reasoningTokens: current.thinkingTokens === undefined ? null : Math.max(0, current.thinkingTokens - (previous?.thinkingTokens ?? 0)),
      costUSD: delta('costUSD'),
      requests: requests.get(model) ?? null
    };
    if (entry.inputTokens || entry.outputTokens || entry.cacheReadTokens || entry.cacheWriteTokens) usage.push(entry);
  }
  return usage;
}

const CONTEXT_FULL = '上下文已满，请压缩上下文或新开对话';
const TERMINAL_REASONS: Record<string, string> = {
  prompt_too_long: CONTEXT_FULL,
  blocking_limit: CONTEXT_FULL,
  api_error: 'Claude 多次请求失败后停止',
  model_error: '模型返回了错误',
  image_error: '对话中的图片无法处理',
  malformed_tool_use_exhausted: 'Claude 多次生成无效的工具调用后停止',
  budget_exhausted: '本轮的 token 预算已用完',
  rapid_refill_breaker: '压缩后上下文增长过快，Claude 已停止',
  turn_setup_failed: 'Claude 无法开始这一轮',
  max_turns: '已达到本轮的最大步数'
};

function terminalReasonText(reason: SDKResultMessage['terminal_reason']): string | null {
  return (reason && TERMINAL_REASONS[reason]) ?? null;
}

function resultSubtypeText(subtype: string): string {
  if (subtype === 'error_max_turns') return TERMINAL_REASONS.max_turns!;
  if (subtype === 'error_max_budget_usd') return '已达到费用上限';
  return 'Claude Code 运行出错';
}
