import type { ChangeSet, Item, Task } from '../contracts/records.ts';
import { truncateStrings } from '../core/text.ts';

/// Longer strings in item data are cut when sent; `item.get` returns them whole.
const WIRE_TEXT_LIMIT = 16 * 1024;

export type WireItem = Item & { truncated?: string[] };
export type WireTask = Omit<Task, 'input' | 'checkpoint' | 'result'>;

export function wireItem(item: Item): WireItem {
  const { value, truncated } = truncateStrings(item.data, WIRE_TEXT_LIMIT);
  return truncated.length ? { ...item, data: value, truncated } : item;
}

/// What a task's handler keeps in it is the extension's business; clients see its progress.
export function wireTask(task: Task): WireTask {
  const { input: _input, checkpoint: _checkpoint, result: _result, ...visible } = task;
  return visible;
}

export function wireChanges(changes: ChangeSet) {
  return { ...changes, items: changes.items.map(wireItem), tasks: changes.tasks.map(wireTask) };
}
