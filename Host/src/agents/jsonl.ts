import { createReadStream } from 'node:fs';

/// A line's JSON object, or null: a line cut short by a session still being written counts as none.
export function parseObject(text: string): Record<string, any> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/// The lines of a JSON Lines file, read as it streams in, ending only at LF as `readLines`
/// (contracts/line-process.ts) does.
export async function* fileLines(path: string): AsyncIterable<string> {
  let rest = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8' }) as AsyncIterable<string>) {
    rest += chunk;
    let start = 0;
    for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n', start)) {
      yield rest.slice(start, end).replace(/\r$/, '');
      start = end + 1;
    }
    rest = rest.slice(start);
  }
  if (rest) yield rest;
}
