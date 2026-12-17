import type { ChangeSet, Item, Task } from '../contracts/records.ts';
import { truncateStrings } from '../core/text.ts';

const WIRE_TEXT_LIMIT = 16 * 1024;

export type WireItem = Item & { truncated?: string[] };
export type WireTask = Omit<Task, 'input' | 'checkpoint' | 'result'>;

export function wireItem(item: Item): WireItem {
  const { value, truncated } = truncateStrings(item.data, WIRE_TEXT_LIMIT);
  return truncated.length ? { ...item, data: value, truncated } : item;
}

export function wireTask(task: Task): WireTask {
  const { input: _input, checkpoint: _checkpoint, result: _result, ...visible } = task;
  return visible;
}

export function wireChanges(changes: ChangeSet) {
  return { ...changes, items: changes.items.map(wireItem), tasks: changes.tasks.map(wireTask) };
}
