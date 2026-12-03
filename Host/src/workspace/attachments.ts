import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Attachment } from '../contracts/records.ts';
import { MAX_KEPT_BYTES, mimeType } from '../contracts/media-types.ts';
import { newId } from '../store/ids.ts';
import type { Store } from '../store/store.ts';

/// A phone's video as it was recorded, a few minutes of it.
export const MAX_ATTACHMENT_BYTES = 1024 * 1024 * 1024;

/// Files clients upload for a message, and copies of what agents show. They live outside every
/// workspace; agents read them by path, and the attachment directory is added to the directories
/// an agent may read.
export class AttachmentStore {
  readonly directory: string;
  #store: Store;

  constructor(directory: string, store: Store) {
    this.directory = directory;
    this.#store = store;
  }

  /// `id`: one another machine gave it, for a conversation that moved here with its ids.
  async save(input: { name: string; mimeType: string; conversationId: string | null; body: Readable; limit?: number; id?: string }): Promise<Attachment> {
    const limit = input.limit ?? MAX_ATTACHMENT_BYTES;
    const id = input.id ?? newId();
    const name = safeName(input.name);
    const folder = join(this.directory, id);
    await mkdir(folder, { recursive: true });
    const path = join(folder, name);
    let size = 0;
    const hash = createHash('sha256');
    try {
      await pipeline(input.body, async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > limit) throw new Error(`附件超过 ${Math.round(limit / 1024 / 1024)} MB`);
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(path));
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
    const attachment: Attachment = {
      id, name, mimeType: input.mimeType || 'application/octet-stream', size, path, sha256: hash.digest('hex'),
      conversationId: input.conversationId, createdAt: new Date().toISOString()
    };
    this.#store.insertAttachment(attachment);
    return attachment;
  }

  /// A copy of a file in the conversation, so what was shown stays as it was. The same bytes in
  /// the same conversation are the same attachment.
  async keepFile(conversationId: string, path: string): Promise<Attachment> {
    return this.#once(await this.save({ name: basename(path), mimeType: mimeType(path), conversationId, body: createReadStream(path), limit: MAX_KEPT_BYTES }));
  }

  async keepBytes(conversationId: string | null, name: string, type: string, bytes: Uint8Array): Promise<Attachment> {
    return this.#once(await this.save({ name, mimeType: type, conversationId, body: Readable.from([bytes]), limit: MAX_KEPT_BYTES }));
  }

  async #once(saved: Attachment): Promise<Attachment> {
    const earlier = saved.conversationId ? this.#store.sameAttachment(saved) : null;
    if (!earlier) return saved;
    await this.remove(saved.id);
    return earlier;
  }

  async remove(id: string): Promise<void> {
    this.#store.removeAttachment(id);
    await rm(join(this.directory, id), { recursive: true, force: true });
  }

  get(id: string): Attachment | null {
    return this.#store.attachment(id);
  }

  /// Removes attachments no message refers to any more, uploaded before `olderThan` and not held
  /// in a draft since `heldBefore`.
  async sweep(olderThan: Date, heldBefore: Date): Promise<number> {
    const unused = await this.#store.removeUnusedAttachments(olderThan, heldBefore);
    for (const attachment of unused) await rm(join(this.directory, attachment.id), { recursive: true, force: true });
    return unused.length;
  }
}

function safeName(name: string): string {
  const cleaned = basename(name).replace(/[\u0000-\u001f/\\:]/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned.slice(0, 200) : 'file';
}
