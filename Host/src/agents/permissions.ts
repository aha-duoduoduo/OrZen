import { DEFAULT_PERMISSION_OPTION, type PermissionMode } from '../contracts/agents.ts';
import type { SettingSpec } from '../contracts/extensions.ts';

/// Claude Code's, wherever it runs: here, or on another machine for this one.
export const CLAUDE_PERMISSION_MODES: PermissionMode[] = [
  { id: 'default', name: '逐项确认', description: '修改文件、运行命令前先问你', changes: 'ask' },
  { id: 'acceptEdits', name: '自动接受修改', description: '直接修改文件，运行命令前先问你' },
  { id: 'plan', name: '先出计划', description: '只读分析并给出计划，你确认后才动手', changes: 'never' },
  { id: 'auto', name: '自动判断', description: '由 Claude Code 判断哪些操作需要问你' },
  { id: 'bypassPermissions', name: '完全放开', description: '不再询问，所有操作直接执行' }
];

/// The option every agent with permission modes has: the mode its conversations start in, which the
/// user sets for each. They all start with the one that asks about nothing (2026-11-02, the user's
/// choice).
export function defaultPermissionOption(modes: PermissionMode[], opened: string): SettingSpec {
  return {
    key: DEFAULT_PERMISSION_OPTION, label: '默认权限', type: 'choice', default: opened,
    choices: modes.map(mode => ({ value: mode.id, label: mode.name }))
  };
}
