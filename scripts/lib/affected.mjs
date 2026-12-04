// The checks a change needs (scripts/test-changed.sh): reads the changed files, one a line, paths
// from the repository's root, and prints a line per check, `<check> <argument>…`:
//   host <test file>…       the Host's tests that import a changed file, directly or through others,
//                           and a changed plugin's own tests
//   host-types              the Host changed, but none of its tests reaches the change
//   push | kit | tunnel     PushService's, OrZenKit's or the tunnel's tests
//   mac                     the Mac app builds (scripts/build-mac.sh)
//   phone                   the phone's app: no test is picked, one of its UI tests is chosen by hand
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2]);
const changed = readFileSync(0, 'utf8').split('\n').filter(Boolean);
const checks = new Map();
// The phone app's folders and project, which scripts/lib/phone.sh names where the phone is built.
const phonePaths = new Set((process.env.ORZEN_PHONE_PATHS ?? '').split(' ').filter(Boolean));
const add = (check, ...args) => { const list = checks.get(check) ?? new Set(); args.forEach((arg) => list.add(arg)); checks.set(check, list); };

const files = (folder) => {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|mts|mjs|js)$/.test(name)) found.push(path);
    }
  };
  if (existsSync(folder)) walk(folder);
  return found;
};

// The Host's modules, each with the modules that import it.
const host = join(root, 'Host');
const importers = new Map();
for (const file of files(host)) {
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const target = resolve(dirname(file), match[1]);
    const list = importers.get(target) ?? [];
    list.push(file);
    importers.set(target, list);
  }
}
const hostTests = (start) => {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) for (const next of importers.get(queue.shift()) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return [...seen].filter((file) => file.endsWith('.test.ts')).map((file) => relative(host, file));
};

// Stand-in agents and recorded samples are not imported: the tests name them, by file name or, for the
// protocol's samples, by message name.
const testTexts = [...files(host), ...files(join(root, 'Plugins'))].filter((file) => file.endsWith('.test.ts'))
  .map((file) => [file, readFileSync(file, 'utf8')]);
const namedBy = (path) => {
  const name = path.split('/').at(-1).replace(/\.[^.]+$/, '');
  return testTexts.filter(([, text]) => text.includes(name)).map(([file]) => relative(host, file));
};

for (const path of changed) {
  const [top] = path.split('/');
  if (top === 'Host') {
    const sample = /^Host\/(test|protocol)\//.test(path) && !path.endsWith('.test.ts');
    // The push service's and OrZenKit's tests read the protocol's samples too.
    if (path.startsWith('Host/protocol/')) { add('push'); add('kit'); }
    if (/\.(ts|mts|mjs|js)$/.test(path) || sample) {
      const tests = [...(/\.(ts|mts|mjs|js)$/.test(path) ? hostTests(join(root, path)) : []), ...(sample ? namedBy(path) : [])];
      tests.length ? add('host', ...tests) : add('host-types');
    } else if (path === 'Host/package.json' || path === 'Host/package-lock.json' || path === 'Host/tsconfig.json') add('host-types');
  } else if (top === 'Plugins') {
    // A plugin's own tests, beside it, run as the Host's are.
    const folder = join(root, path.split('/').slice(0, 2).join('/'));
    const tests = files(folder).filter((file) => file.endsWith('.test.ts'));
    tests.length ? add('host', ...tests) : add('host-types');
  } else if (top === 'PushService') add('push');
  else if (top === 'OrZenKit') { add('kit'); add('mac'); }
  else if (top === 'Tunnel') add('tunnel');
  else if (['OrZenMac', 'OrZenShared', 'OrZenVoice'].includes(top) || ['project.yml', 'project-base.yml', 'Config/identity.xcconfig'].includes(path)) {
    add('mac');
    if (top !== 'OrZenMac') add('phone');
  } else if (phonePaths.has(top) || phonePaths.has(path)) add('phone');
}
if (checks.has('host')) checks.delete('host-types');
for (const [check, args] of checks) console.log([check, ...[...args].sort()].join(' '));
