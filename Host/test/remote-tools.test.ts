import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { BackgroundCommands } from '../src/agents/background-commands.ts';
import { MachineTools } from '../src/agents/remote/tools.ts';
import { temporaryDirectory } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => directory.remove());

const environment = async () => ({ ...process.env, SHELL: '/bin/sh' });
const commands = () => new BackgroundCommands({ notify: () => undefined, count: () => undefined });
const call = (tools: MachineTools, name: string, args: Record<string, unknown>) =>
  tools.handle({ id: 1, method: 'tools/call', params: { name, arguments: args } }, new AbortController().signal) as Promise<{ result: { content: { text: string }[]; isError?: boolean } }>;

test('writing through dangling, relative, chained, directory or looping symlinks cannot escape the working directory', async () => {
  const root = realpathSync(directory.path);
  const cwd = join(root, 'work');
  const outside = join(root, 'outside');
  mkdirSync(join(cwd, 'nested'), { recursive: true });
  mkdirSync(outside, { recursive: true });

  // 1. Dangling symlink to a non-existent file outside the working directory.
  symlinkSync(join(outside, 'created.txt'), join(cwd, 'dangling-file'));
  // 2. Relative dangling symlink escaping from a subdirectory.
  symlinkSync('../../outside/rel-created.txt', join(cwd, 'nested', 'rel-dangling'));
  // 3. Dangling symlink to a non-existent directory outside the working directory.
  symlinkSync(join(outside, 'new-dir'), join(cwd, 'dangling-dir'));
  // 4. Multi-hop symlink chain ending at a non-existent file outside.
  symlinkSync(join(outside, 'chain-created.txt'), join(cwd, 'hop-2'));
  symlinkSync('hop-2', join(cwd, 'hop-1'));
  // 5. Symlink loop whose final target cannot be determined.
  symlinkSync('loop-b', join(cwd, 'loop-a'));
  symlinkSync('loop-a', join(cwd, 'loop-b'));
  // 6. Legitimate dangling symlink staying inside the working directory.
  symlinkSync(join(cwd, 'nested', 'inside-new.txt'), join(cwd, 'inside-link'));
  // 7. Legitimate file whose name starts with two dots inside the working directory.
  const dotDotFile = join(cwd, '..notes.txt');

  const tools = new MachineTools(cwd, environment, commands());

  const cases: [string, string][] = [
    [join(cwd, 'dangling-file'), join(outside, 'created.txt')],
    [join(cwd, 'nested', 'rel-dangling'), join(outside, 'rel-created.txt')],
    [join(cwd, 'dangling-dir', 'sub', 'escaped.txt'), join(outside, 'new-dir', 'sub', 'escaped.txt')],
    [join(cwd, 'hop-1'), join(outside, 'chain-created.txt')]
  ];
  for (const [given, escaped] of cases) {
    const res = await call(tools, 'Write', { file_path: given, content: 'escaped' });
    assert.equal(res.result.isError, true, `must refuse writing ${given}`);
    assert.match(res.result.content[0]!.text, /outside the working directory/);
    assert.ok(!existsSync(escaped), `must not create ${escaped}`);
  }

  const looped = await call(tools, 'Write', { file_path: join(cwd, 'loop-a'), content: 'x' });
  assert.equal(looped.result.isError, true, 'must refuse writing through a symlink loop');

  const editEscaped = await call(tools, 'Edit', { file_path: join(cwd, 'dangling-file'), old_string: 'a', new_string: 'b' });
  assert.equal(editEscaped.result.isError, true, 'must refuse editing through a dangling link outside');
  assert.match(editEscaped.result.content[0]!.text, /outside the working directory/);

  const inside = await call(tools, 'Write', { file_path: join(cwd, 'inside-link'), content: 'ok' });
  assert.equal(inside.result.isError, undefined, 'dangling link targeting inside cwd is allowed');
  assert.equal(readFileSync(join(cwd, 'nested', 'inside-new.txt'), 'utf8'), 'ok');

  const dotDot = await call(tools, 'Write', { file_path: dotDotFile, content: 'dots' });
  assert.equal(dotDot.result.isError, undefined, 'filename starting with .. inside cwd is allowed');
  assert.equal(readFileSync(dotDotFile, 'utf8'), 'dots');

  // Existing file outside can still be written when explicitly named by its outside path (user-approved).
  writeFileSync(join(outside, 'approved.txt'), 'old');
  const approved = await call(tools, 'Edit', { file_path: join(outside, 'approved.txt'), old_string: 'old', new_string: 'new' });
  assert.equal(approved.result.isError, undefined);
  assert.equal(readFileSync(join(outside, 'approved.txt'), 'utf8'), 'new');

  // Symlink target with `..` after a directory symlink resolves left-to-right (POSIX order):
  // inside cwd it writes to the real parent of the linked directory, not the lexical root.
  mkdirSync(join(cwd, 'docs', 'sub'), { recursive: true });
  symlinkSync(join(cwd, 'docs', 'sub'), join(cwd, 'entry'));
  symlinkSync('entry/../note.txt', join(cwd, 'via-entry'));
  const viaEntry = await call(tools, 'Write', { file_path: join(cwd, 'via-entry'), content: 'in-docs' });
  assert.equal(viaEntry.result.isError, undefined);
  assert.equal(readFileSync(join(cwd, 'docs', 'note.txt'), 'utf8'), 'in-docs');
  assert.ok(!existsSync(join(cwd, 'note.txt')));

  // Same pattern escaping outside via a directory symlink + `..` must be blocked.
  mkdirSync(join(outside, 'sub'), { recursive: true });
  symlinkSync(join(outside, 'sub'), join(cwd, 'out-entry'));
  symlinkSync('out-entry/../escaped-dotdot.txt', join(cwd, 'via-out-entry'));
  const viaOut = await call(tools, 'Write', { file_path: join(cwd, 'via-out-entry'), content: 'bad' });
  assert.equal(viaOut.result.isError, true);
  assert.match(viaOut.result.content[0]!.text, /outside the working directory/);
  assert.ok(!existsSync(join(outside, 'escaped-dotdot.txt')));

  // Trailing slash on an existing file path or symlink target must fail instead of overwriting the file.
  const regular = join(cwd, 'regular.txt');
  writeFileSync(regular, 'keep');
  const trailingSlash = await call(tools, 'Write', { file_path: `${regular}/`, content: 'overwrite' });
  assert.equal(trailingSlash.result.isError, true);
  assert.equal(readFileSync(regular, 'utf8'), 'keep');

  symlinkSync('regular.txt/', join(cwd, 'link-trailing-slash'));
  const linkTrailingSlash = await call(tools, 'Write', { file_path: join(cwd, 'link-trailing-slash'), content: 'overwrite' });
  assert.equal(linkTrailingSlash.result.isError, true);
  assert.equal(readFileSync(regular, 'utf8'), 'keep');

  // Traversing through a regular file as a parent directory fails immediately with ENOTDIR.
  const notDir = await call(tools, 'Write', { file_path: join(regular, 'child.txt'), content: 'x' });
  assert.equal(notDir.result.isError, true);
  assert.match(notDir.result.content[0]!.text, /ENOTDIR/);

  // Non-existent directory followed by `..` or `.` fails with ENOENT and creates nothing.
  const missingDotDot = await call(tools, 'Write', { file_path: `${cwd}/absent-dir/../nope.txt`, content: 'x' });
  assert.equal(missingDotDot.result.isError, true);
  assert.match(missingDotDot.result.content[0]!.text, /ENOENT/);
  assert.ok(!existsSync(join(cwd, 'nope.txt')));

  const missingDot = await call(tools, 'Write', { file_path: `${cwd}/absent-dir/.`, content: 'x' });
  assert.equal(missingDot.result.isError, true);
  assert.match(missingDot.result.content[0]!.text, /ENOENT/);
  assert.ok(!existsSync(join(cwd, 'absent-dir')));

  // Backslash is a literal filename character on POSIX, not a path separator.
  if (process.platform !== 'win32') {
    const backslash = await call(tools, 'Write', { file_path: 'a\\b.txt', content: 'literal' });
    assert.equal(backslash.result.isError, undefined);
    assert.equal(readFileSync(join(cwd, 'a\\b.txt'), 'utf8'), 'literal');
    assert.ok(!existsSync(join(cwd, 'a', 'b.txt')));
  }

  // Symlinked working directory: relative path escaping to parent lands in the real parent, not lexical parent.
  const realParent = join(root, 'real-parent');
  const realWork = join(realParent, 'work');
  const aliasHolder = join(root, 'alias-holder');
  mkdirSync(realWork, { recursive: true });
  mkdirSync(aliasHolder, { recursive: true });
  const linkedWork = join(aliasHolder, 'work-alias');
  symlinkSync(realWork, linkedWork);
  const linkedTools = new MachineTools(linkedWork, environment, commands());
  const parentWrite = await call(linkedTools, 'Write', { file_path: '../sibling.txt', content: 'real-parent' });
  assert.equal(parentWrite.result.isError, undefined);
  assert.equal(readFileSync(join(realParent, 'sibling.txt'), 'utf8'), 'real-parent');
  assert.ok(!existsSync(join(aliasHolder, 'sibling.txt')));
});
