import { existsSync } from 'node:fs';
import { join } from 'node:path';

/// The global rules file an agent reads from its folder: the first of `names` there, else the one
/// it would read once written (the first that is not an override).
export function rulesFile(folder: string, names: string[]): string {
  const found = names.find(name => existsSync(join(folder, name)));
  return join(folder, found ?? names.find(name => !name.includes('override')) ?? names[0]!);
}
