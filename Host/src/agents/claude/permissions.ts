import type { PermissionMode, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { RequestAnswer, RequestData } from '../../contracts/records.ts';
import { answersByQuestion, askedQuestions } from '../questions.ts';
import { classifyTool, permissionAction } from '../tools.ts';

export interface PermissionContext {
  suggestions?: PermissionUpdate[];
  title?: string;
  description?: string;
  suppressAlwaysAllowRule?: boolean;
  decisionReason?: string;
  /// Set when an ask rule of the user's own settings asked, not one of Claude Code's checks.
  matchedAskRule?: object;
  toolUseID: string;
}

/// Claude Code checks an `rm` whose target it cannot be sure of before it runs (a variable that
/// may be empty, a relative path after `cd`, a command's output) or that reaches a directory like
/// `~`, and asks even with permissions bypassed. Bypassed, the user is not asked: the call is
/// refused with the check's reason and Claude writes the command so its target is known, as Codex
/// refuses `rm -f` when it never asks. An ask rule of the user's own still asks.
export function refusedWhenBypassed(permissionMode: string, context: PermissionContext): PermissionResult | null {
  if (permissionMode !== 'bypassPermissions' || context.matchedAskRule) return null;
  if (!/^Dangerous rm(?:dir)? operation/.test(context.decisionReason ?? '')) return null;
  return {
    behavior: 'deny',
    message: `${context.decisionReason}\n完全放开时这类删除不询问用户，直接拒绝：改成运行前就能确定目标的写法（写明绝对路径，或用 \${NAME:?}）再执行。`
  };
}

/// What the user is asked when Claude Code calls `canUseTool`: a permission, the questions of
/// AskUserQuestion, or the plan of ExitPlanMode.
export function describeRequest(toolName: string, input: Record<string, unknown>, context: PermissionContext): RequestData {
  if (toolName === 'AskUserQuestion') return { request: 'question', questions: askedQuestions(input) };
  if (toolName === 'ExitPlanMode') return { request: 'plan', plan: String(input.plan ?? '') };
  return {
    request: 'permission',
    action: permissionAction(classifyTool(toolName, input).kind),
    tool: toolName,
    input,
    ...(context.title ? { title: context.title } : {}),
    ...(context.description ? { description: context.description } : {}),
    canAllowForSession: Boolean(context.suggestions?.length) && !context.suppressAlwaysAllowRule,
    ...(commandRules(context.suggestions).length ? { sessionRules: commandRules(context.suggestions) } : {}),
    toolItemId: context.toolUseID
  };
}

/// The commands Claude Code's suggested rules allow, by how they start: `Bash(mkdir:*)` is "mkdir".
function commandRules(suggestions: PermissionUpdate[] | undefined): string[] {
  return (suggestions ?? []).flatMap(update => update.type === 'addRules' && update.behavior === 'allow'
    ? update.rules.filter(rule => rule.toolName === 'Bash' && rule.ruleContent).map(rule => rule.ruleContent!.replace(/:\*$|\s\*$/, '').trim())
    : []);
}

/// The answer turned into what Claude Code expects back. A written reply declines and tells
/// Claude what to do instead, as typing a correction in a terminal does.
export function permissionResult(
  request: RequestData,
  input: Record<string, unknown>,
  context: PermissionContext,
  answer: RequestAnswer
): PermissionResult {
  if (request.request === 'question') {
    if (!('answers' in answer)) return { behavior: 'deny', message: ('message' in answer ? answer.message?.trim() : '') || '用户没有回答' };
    return { behavior: 'allow', updatedInput: { ...input, answers: answersByQuestion(request.questions, answer.answers) } };
  }
  if (!('decision' in answer)) return { behavior: 'deny', message: '用户没有回答' };
  // An approved plan goes on in the mode chosen with it, as Claude Code's own prompt offers.
  if (answer.decision === 'allow' && request.request === 'plan' && answer.permissionMode) {
    return {
      behavior: 'allow', updatedInput: input,
      updatedPermissions: [{ type: 'setMode', mode: answer.permissionMode as PermissionMode, destination: 'session' }]
    };
  }
  if (answer.decision === 'allow') return { behavior: 'allow', updatedInput: input };
  // Claude Code suggests rules for the project's settings; allowed “for the conversation”, they
  // hold for this session only, as the button says.
  if (answer.decision === 'allowForSession') {
    const forSession = (context.suggestions ?? []).map(update => ('destination' in update ? { ...update, destination: 'session' as const } : update));
    return { behavior: 'allow', updatedInput: input, ...(request.request === 'permission' ? { updatedPermissions: forSession } : {}) };
  }
  return { behavior: 'deny', message: answer.message?.trim() || '用户拒绝了这次操作' };
}
