import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const FIXTURES = join(import.meta.dirname, '../protocol/fixtures');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;

export function stable(value: unknown, dataDirectory: string, ids: Map<string, string>): unknown {
  const text = JSON.stringify(value, null, 2)
    .split(dataDirectory).join('/data')
    .split(homedir()).join('/Users/me')
    .replace(UUID, id => {
      if (!ids.has(id)) ids.set(id, `id-${ids.size + 1}`);
      return ids.get(id)!;
    })
    .replace(TIME, '2026-01-01T00:00:00.000Z')
    .replace(/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}/g, '2026-01-01-0000abcd')
    .replace(/"(durationMs|dueAt)": \d+/g, '"$1": 0');
  return JSON.parse(text);
}

export function check(name: string, value: unknown, { compact = false } = {}): void {
  const path = join(FIXTURES, `${name}.json`);
  const text = compact
    ? `{\n${Object.entries(value as object).map(([key, part]) => `${JSON.stringify(key)}: ${Array.isArray(part) ? `[\n${part.map(entry => JSON.stringify(entry)).join(',\n')}\n]` : JSON.stringify(part)}`).join(',\n')}\n}\n`
    : `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_FIXTURES === '1') {
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(path, text);
    return;
  }
  assert.equal(text, readFileSync(path, 'utf8'), `${name}.json 与协议样例不一致；确认改动后用 UPDATE_FIXTURES=1 重新生成`);
}

