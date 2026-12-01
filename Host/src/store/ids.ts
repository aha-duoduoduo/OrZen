import { randomBytes, randomInt } from 'node:crypto';

let lastTime = 0;
let sequence = 0;

/// A UUIDv7: unique across machines and ordered by creation time, so records sort by ID. The 12
/// bits after the version count up within a millisecond from a random start (RFC 9562, method 1),
/// so IDs made in the same millisecond keep the order they were made in; a clock set back does
/// not reorder them either.
export function newId(): string {
  const time = Date.now();
  if (time > lastTime) {
    lastTime = time;
    sequence = randomInt(0x800);
  } else if (++sequence > 0xfff) {
    lastTime += 1;
    sequence = 0;
  }
  const bytes = randomBytes(16);
  bytes.writeUIntBE(lastTime, 0, 6);
  bytes[6] = 0x70 | (sequence >> 8);
  bytes[7] = sequence & 0xff;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
