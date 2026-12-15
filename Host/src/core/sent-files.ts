import { closeSync, openSync, readSync } from 'node:fs';
import type { AgentTurnInput, StoredAttachment } from '../contracts/agents.ts';
import type { AttachmentRef, Item, Sender, TurnInput } from '../contracts/records.ts';

// Text files another conversation sent with its message. Claude Code puts a mentioned file's whole
// text into the context, where every later call reads it again: 20 test logs cost 110,000 bytes
// for the four that were wanted (2026-12-12). So only short ones go as files; of the others the
// agent gets the name, the size, how it begins and where it is. What the user attached is not
// touched.

/// A text file up to this many bytes goes as it is, while the message's come to no more than
/// `WHOLE_TOTAL` together. Of 338 files conversations had sent by 2026-12-13, 119 were this short;
/// messages with many had some 10 KB in each.
const WHOLE = 4_000;
const WHOLE_TOTAL = 16_000;
const OPENING_LINES = 3;
const OPENING_LINE = 160;

/// The message for the agent, after what extensions add: their text, and earlier attachments
/// they hand over, which come before the message's own.
export function forAgent(userItem: Item, input: TurnInput, added: { text: string[]; attachments: AttachmentRef[] }, stored: (input: TurnInput) => StoredAttachment[]): AgentTurnInput {
  const from = (userItem.data.from as Sender | undefined)?.kind;
  const all = [...added.attachments, ...(from === 'agent' ? input.attachments.map(file => ({ ...file, sent: true as const })) : input.attachments)];
  const { files, note } = shortened(all.filter(file => file.sent), file => stored({ text: '', attachments: [file] })[0]?.path ?? null);
  const attachments = stored({ ...input, attachments: all.filter(file => !file.sent || files.includes(file)) });
  return { messageId: userItem.id, text: input.text, attachments, context: note ? [...added.text, note] : added.text, fromUser: from === 'user' };
}

/// The files that go with the message, and what it says of the ones left out, if any. `pathOf`
/// gives where this machine keeps one.
function shortened(files: AttachmentRef[], pathOf: (file: AttachmentRef) => string | null): { files: AttachmentRef[]; note: string | null } {
  const whole: AttachmentRef[] = [];
  const told: string[] = [];
  let total = 0;
  for (const file of files) {
    const path = pathOf(file);
    const opening = path ? openingOf(path) : null;
    if (!path || opening === null) {
      whole.push(file);
    } else if (file.size <= WHOLE && total + file.size <= WHOLE_TOTAL) {
      total += file.size;
      whole.push(file);
    } else {
      told.push([`- ${file.name} (${file.size} bytes), at ${path}`, ...opening.map(line => `    ${line}`)].join('\n'));
    }
  }
  if (!told.length) return { files: whole, note: null };
  return {
    files: whole,
    note: `[${told.length === 1 ? 'A file' : `${told.length} files`} attached to this message, not given in full: the name, size, path and first lines. Read or search at its path what you need of it.]\n${told.join('\n')}`
  };
}

/// The first lines of a text file that have anything in them; null for one that is not text, or
/// cannot be read.
function openingOf(path: string): string[] | null {
  const start = Buffer.alloc(4096);
  let read: number;
  try {
    const file = openSync(path, 'r');
    try {
      read = readSync(file, start, 0, start.length, 0);
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
  const bytes = start.subarray(0, read);
  // Windows tools write text as UTF-16, which is full of zeros as other files that are not text are.
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (!wide && (bytes.includes(0) || bytes.subarray(0, 5).toString('latin1') === '%PDF-')) return null;
  const text = wide ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
  // A line with characters that could not be read (another encoding, or cut where the reading
  // stopped) says nothing.
  return text.split(/\r?\n/).filter(line => line.trim() && !line.includes('\ufffd')).slice(0, OPENING_LINES)
    .map(line => (line.length > OPENING_LINE ? `${line.slice(0, OPENING_LINE)}…` : line));
}
