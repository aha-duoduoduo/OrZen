import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';

// The rules in docs/host.md that keep the kernel thin, checked on the source.

const SOURCE = resolve(import.meta.dirname, '../src');
/// A file past this many lines holds more than one job and is split by job. Up to 1,500 lines is
/// allowed only for a file listed in LONG_FILES with the reason it stays whole.
const FILE_LIMIT = 700;
const LONG_FILE_LIMIT = 1_500;
const LONG_FILES: Record<string, string> = {};
/// Files outside the store that read another program's own SQLite database, read-only, with why
/// there is no other way to the data. They never open OrZen's database.
const OTHER_DATABASES: Record<string, string> = {
  // OpenCode 2 (2.4.5, 2026-12-07) keeps a sign-in made with its own command only in its database,
  // not in auth.json.
  'agents/acp/opencode-usage.ts': "reads the OpenCode Go key from OpenCode 2's credential table"
};

const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? files(join(directory, entry.name)) : entry.name.endsWith('.ts') ? [join(directory, entry.name)] : []);
const sources = files(SOURCE).map(path => ({ path: relative(SOURCE, path), text: readFileSync(path, 'utf8') }));
const imports = (file: { path: string; text: string }) => [...file.text.matchAll(/from '(\.[^']+)'/g)]
  .map(match => relative(SOURCE, resolve(SOURCE, dirname(file.path), match[1]!)));
const area = (path: string) => path.split('/').slice(0, path.startsWith('agents/') || path.startsWith('extensions/') ? 2 : 1).join('/');

test('dependencies point one way: agents and extensions see only contracts (and the identity), and none of them each other but the code extensions share', () => {
  const allowed = (from: string, to: string): boolean => {
    if (to.startsWith('contracts/')) return true;
    // The app's identity: read once from Config/identity.xcconfig, it imports nothing of the Host.
    if (to === 'identity.ts') return true;
    if (from.startsWith('contracts/')) return false;
    if (from.startsWith('agents/')) {
      return to.startsWith(`${area(from)}/`) || (!to.slice('agents/'.length).includes('/') && to.startsWith('agents/'));
    }
    if (from.startsWith('extensions/')) return to.startsWith(`${area(from)}/`) || to.startsWith('extensions/shared/');
    if (from.startsWith('store/')) return to.startsWith('store/');
    if (from.startsWith('core/')) return to.startsWith('core/') || to.startsWith('store/');
    if (from.startsWith('server/')) return ['server/', 'core/', 'store/', 'workspace/'].some(prefix => to.startsWith(prefix));
    if (from.startsWith('workspace/')) return to.startsWith('store/');
    return true;
  };
  const violations = sources.flatMap(file => imports(file).filter(to => !allowed(file.path, to)).map(to => `${file.path} → ${to}`));
  assert.deepEqual(violations, []);
});

test('only the store writes SQL, and only the state transitions save conversations, turns, items and threads', () => {
  const sql = sources.filter(file => !file.path.startsWith('store/') && !OTHER_DATABASES[file.path] &&
    (file.text.includes("'node:sqlite'") || /['`"]\s*(SELECT|INSERT INTO|UPDATE \w+ SET|DELETE FROM|CREATE TABLE)\b/.test(file.text)));
  assert.deepEqual(sql.map(file => file.path), []);
  const saves = sources.filter(file => file.path !== 'store/store.ts' && !file.path.startsWith('core/transitions/') && /\b(tx|writer)\.put(Conversation|Turn|Item|Thread)\(/.test(file.text));
  assert.deepEqual(saves.map(file => file.path), []);
});

test('no file grows long enough to hold several jobs', () => {
  const launcher = files(resolve(SOURCE, '../launcher')).map(path => ({ path: relative(SOURCE, path), text: readFileSync(path, 'utf8') }));
  const over = [...sources, ...launcher].map(file => ({ path: file.path, lines: file.text.split('\n').length }))
    .filter(({ path, lines }) => lines > (LONG_FILES[path] ? LONG_FILE_LIMIT : FILE_LIMIT))
    .map(({ path, lines }) => `${path}: ${lines}`);
  assert.deepEqual(over, []);
});
