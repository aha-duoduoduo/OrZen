// A reporter for node's test runner (`--test-reporter`) that writes only the outcome: how many
// passed, failed and were skipped, and for each failure its name, where it failed and the first
// lines of its error. The full run goes to another reporter, into the log.
import { basename, resolve } from 'node:path';
import { inspect } from 'node:util';

const shown = 10;
const lines = 4;
// An assertion's diff: its header, then the lines that differ.
const diffLines = 6;

/// A line with the folder's own paths shortened to the file's.
const here = `${process.cwd()}/`;
const local = line => line.replaceAll(`file://${here}`, '').replaceAll(here, '');

/// The error a test failed with, rather than the runner's wrapper around it.
const cause = error => (error?.code === 'ERR_TEST_FAILURE' && error.cause ? error.cause : error);

/// Where in the test file it failed: the first frame of the stack in that file.
function place(data, error) {
  const file = data.file ?? '';
  const frame = String(error?.stack ?? '').split('\n').find(line => file && line.includes(file));
  const at = frame?.match(/:(\d+):\d+\)?$/)?.[1] ?? data.line;
  return file ? `${basename(file)}:${at}` : '';
}

/// A value as text, also one String() cannot convert: an object a test threw without a prototype
/// stopped the whole summary on 2026-11-29, and the failure with it.
function readable(value) {
  try { return String(value); } catch { return inspect(value, { depth: 2, breakLength: Infinity }); }
}

/// Its first lines, without the stack: an assertion's message and the lines its diff shows differ.
function message(error, stderr) {
  const text = error instanceof Error || typeof error?.message === 'string'
    ? readable(error.message)
    : readable(error ?? '');
  const own = text.split('\n').filter(line => line.trim() && !/^\s+at /.test(line) && line !== 'test failed');
  if (own.length > 0) {
    const header = own.findIndex(line => line.trim() === '+ actual - expected');
    if (header < 0) return own.slice(0, lines);
    const differing = own.slice(header + 1).filter(line => /^[+-] /.test(line) || /^[+-]$/.test(line));
    return [own[0], ...differing].slice(0, diffLines);
  }
  // A file that could not run says why on its own error output: the error's line, and where in the
  // file when node names it.
  const said = stderr.split('\n').filter(line => line.trim());
  const at = said.findIndex(line => /^(\w*Error\b|Error \[)/.test(line));
  if (at < 0) return said.filter(line => !/^\s+at /.test(line)).slice(0, lines);
  const where = said.slice(0, at).find(line => /^file:\/\/.*:\d+$/.test(line));
  return [...(where ? [where] : []), said[at]];
}

export default async function* summary(source) {
  const started = Date.now();
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0, cancelled: 0 };
  const failures = [];
  // Per file, the names of the tests a nested one runs in, and what the file wrote to its error output.
  const paths = new Map();
  const errors = new Map();
  for await (const { type, data } of source) {
    if (type === 'test:stderr') {
      errors.set(resolve(data.file), (errors.get(resolve(data.file)) ?? '') + data.message);
      continue;
    }
    if (type === 'test:start') {
      const path = paths.get(data.file) ?? [];
      path.length = data.nesting;
      path.push(data.name);
      paths.set(data.file, path);
      continue;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') continue;
    if (data.skip) { counts.skip++; continue; }
    if (data.todo) { counts.todo++; continue; }
    if (type === 'test:pass') { counts.pass++; continue; }
    const error = data.details?.error;
    // A test whose subtests failed is named by them.
    if (error?.failureType === 'subtestsFailed') continue;
    // Those a failure stopped before they ran are counted, not named.
    if (error?.failureType === 'cancelledByParent') { counts.cancelled++; continue; }
    counts.fail++;
    const within = (paths.get(data.file) ?? []).slice(0, data.nesting);
    const name = [...within, data.name].join(' › ');
    failures.push({ name, place: place(data, cause(error)), lines: message(cause(error), errors.get(resolve(data.file ?? '')) ?? '') });
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const extra = [counts.cancelled && `未运行 ${counts.cancelled}`, counts.skip && `跳过 ${counts.skip}`, counts.todo && `待做 ${counts.todo}`].filter(Boolean).join('，');
  yield `测试：通过 ${counts.pass}，失败 ${counts.fail}${extra ? `，${extra}` : ''}（${seconds} 秒）\n`;
  for (const failure of failures.slice(0, shown)) {
    yield `✗ ${failure.name}${failure.place ? `（${failure.place}）` : ''}\n`;
    for (const line of failure.lines) yield `    ${local(line).trim().slice(0, 200)}\n`;
  }
  if (failures.length > shown) yield `另有 ${failures.length - shown} 项失败，见日志\n`;
}
