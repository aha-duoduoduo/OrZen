import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';

// Files that go from one machine to another a piece at a time, over the connection between their
// Hosts, so no message is too large: the receiver asks for each piece by its offset.

export const PIECE = 1024 * 1024;

/// A piece of a file from `offset`, as the other machine asked for it.
export async function readPiece(path: string, offset: number): Promise<{ data: string; done: boolean }> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(PIECE);
    const { bytesRead } = await file.read(buffer, 0, PIECE, offset);
    return { data: buffer.subarray(0, bytesRead).toString('base64'), done: bytesRead < PIECE };
  } finally {
    await file.close();
  }
}

/// The bytes of a file on the other machine, each piece fetched with `fetch`.
export function pulled(fetch: (offset: number) => Promise<{ data: string; done: boolean }>): Readable {
  return Readable.from((async function* () {
    for (let offset = 0; ;) {
      const next = await fetch(offset);
      const bytes = Buffer.from(next.data, 'base64');
      offset += bytes.length;
      if (bytes.length) yield bytes;
      if (next.done) return;
    }
  })());
}
