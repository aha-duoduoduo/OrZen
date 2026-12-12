/// Builds and tests among the commands agents ran, by how their programs are called: near enough to
/// see who does it a lot. One whose output goes through another program hides that it failed.

export type Check = 'build' | 'test';

/// What comes ahead of a program on its line.
const AHEAD = /^(?:(?:sudo|time|nice|exec|command|caffeinate|npx|bunx|then|do|if|!|\()\s+(?:-\S+\s+)*|timeout\s+(?:-\S+\s+)*\S+\s+|(?:uv|poetry|pnpm|yarn|bundle)\s+(?:run|exec)\s+|\S*buildqueue\s+run\s+(?:-\S+\s+)*|env\s+|\w+=(?:'[^']*'|"[^"]*"|\S*)\s+)+/;
const TEST = /(?:^|[-_./:])tests?(?:$|[-_./:])|tests?(?:\.\w+)?$/i;
const BUILD = /(?:^|[-_./:])(?:re)?build(?:$|[-_./:])|build(?:\.\w+)?$/i;
/// Programs told to build or test by their first words.
const TOOLS: Record<string, { build: RegExp; test: RegExp }> = {
  swift: { build: /^build\b/, test: /^test\b/ },
  cargo: { build: /^(?:build|check|clippy|install)\b/, test: /^(?:test|nextest)\b/ },
  go: { build: /^(?:build|install|vet)\b/, test: /^test\b/ },
  gradle: { build: /(?:^|[\s:])(?:assemble|build|bundle|compile|install)\w*/, test: /(?:^|[\s:])(?:\w*Test\w*|test|check)\b/ },
  npm: { build: /^(?:run\s+)?[\w:-]*build/, test: /^(?:t\b|test|run\s+[\w:-]*test)/ },
  make: { build: /^(?:$|(?:-\S+\s+)*(?:all|build)\b)/, test: /\b(?:test|check)\b/ },
  docker: { build: /^(?:buildx\s+)?build\b/, test: /^$^/ },
  node: { build: /^$^/, test: /^(?:-\S+\s+)*--test\b/ }
};
const SAME: Record<string, string> = { gradlew: 'gradle', pnpm: 'npm', yarn: 'npm', bun: 'npm' };
const ALWAYS: Record<string, Check> = { pytest: 'test', vitest: 'test', jest: 'test', tsc: 'build' };
const SHELLS = /^(?:ba|z)?sh$|^python[\d.]*$|^node$|^bun$/;

export function checksIn(command: string): Set<Check> {
  const found = new Set<Check>();
  // A script written into a file with the command names programs it does not run.
  const run = command.replace(/<<-?\s*(['"]?)(\w+)\1[^]*?\n\s*\2(?=\n|$)/g, '');
  for (const part of run.split(/&&|\|\|?|;|\n/)) {
    const words = part.trim().replace(AHEAD, '');
    const check = checkOf(words);
    if (check) found.add(check);
  }
  return found;
}

function checkOf(words: string): Check | null {
  const [program = '', rest = ''] = split(words);
  const name = program.slice(program.lastIndexOf('/') + 1);
  if (name === 'xcodebuild') {
    return /(?:^|\s)-(?:version|list|showsdks|showBuildSettings|showdestinations|resolvePackageDependencies)\b/.test(rest) ? null
      : /(?:^|\s)test(?:-without-building)?\b/.test(rest) ? 'test' : 'build';
  }
  if (ALWAYS[name]) return ALWAYS[name];
  const tool = TOOLS[SAME[name] ?? name];
  if (tool?.test.test(rest)) return 'test';
  if (tool?.build.test(rest)) return 'build';
  // A script by its name, run itself or by a shell.
  const script = SHELLS.test(name) ? split(rest.replace(/^(?:-\S+\s+)+/, ''))[0] ?? '' : /[/.]/.test(program) ? program : '';
  const file = script.slice(script.lastIndexOf('/') + 1);
  return TEST.test(file) ? 'test' : BUILD.test(file) ? 'build' : null;
}

function split(words: string): string[] {
  const at = words.search(/\s/);
  return at < 0 ? [words, ''] : [words.slice(0, at), words.slice(at).trim()];
}
