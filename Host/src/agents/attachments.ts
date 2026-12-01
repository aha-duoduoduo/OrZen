/// The picture types every agent here takes as images; other attachments go as files.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isImage(attachment: { mimeType: string }): boolean {
  return IMAGE_TYPES.has(attachment.mimeType);
}

/// An attached file named in the message, for an agent that reads it itself.
export function fileNote(file: { name: string; path: string }): string {
  return `[Attached file: ${file.name} at ${file.path}]`;
}
