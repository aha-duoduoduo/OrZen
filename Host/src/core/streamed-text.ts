import type { Item } from '../contracts/records.ts';

const FLUSH_INTERVAL_MS = 400;

interface StreamBuffer {
  itemId: string;
  text: string;
  timer: NodeJS.Timeout | null;
}

/// The text a turn's items are being written, sent on as it comes and saved every so often.
export class StreamedText {
  #buffers = new Map<string, StreamBuffer>();
  #out: { save(nativeId: string, text: string): void; delta(itemId: string, offset: number, text: string): void };

  constructor(out: { save(nativeId: string, text: string): void; delta(itemId: string, offset: number, text: string): void }) {
    this.#out = out;
  }

  add(nativeId: string, text: string, item: () => Item): void {
    let buffer = this.#buffers.get(nativeId);
    if (!buffer) {
      const { id, data } = item();
      buffer = { itemId: id, text: typeof data.text === 'string' ? data.text : '', timer: null };
      this.#buffers.set(nativeId, buffer);
    }
    const offset = buffer.text.length;
    buffer.text += text;
    this.#out.delta(buffer.itemId, offset, text);
    buffer.timer ??= setTimeout(() => this.#save(nativeId), FLUSH_INTERVAL_MS);
  }

  drop(nativeId: string): void {
    const buffer = this.#buffers.get(nativeId);
    if (buffer?.timer) clearTimeout(buffer.timer);
    this.#buffers.delete(nativeId);
  }

  flush(): void {
    for (const nativeId of [...this.#buffers.keys()]) {
      this.#save(nativeId);
      this.drop(nativeId);
    }
  }

  #save(nativeId: string): void {
    const buffer = this.#buffers.get(nativeId);
    if (!buffer) return;
    buffer.timer = null;
    this.#out.save(nativeId, buffer.text);
  }
}
