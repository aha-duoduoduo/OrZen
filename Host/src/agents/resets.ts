import type { UsageWindow } from '../contracts/agents.ts';

export function resetLabel(clears: string[], windows: UsageWindow[]): string {
  const account = windows.filter(window => !window.model);
  if (account.length && account.every(window => clears.includes(window.id))) return '全量重置';
  const models = windows.filter(window => window.model && clears.includes(window.id));
  if (models.length && models.length === clears.length) return `${models.map(window => window.model).join('、')} 重置`;
  return `${clears.map(id => windows.find(window => window.id === id)?.label ?? id).join('、')}重置`;
}
