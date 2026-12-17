import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function rulesFile(folder: string, names: string[]): string {
  const found = names.find(name => existsSync(join(folder, name)));
  return join(folder, found ?? names.find(name => !name.includes('override')) ?? names[0]!);
}
