const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isImage(attachment: { mimeType: string }): boolean {
  return IMAGE_TYPES.has(attachment.mimeType);
}

export function fileNote(file: { name: string; path: string }): string {
  return `[Attached file: ${file.name} at ${file.path}]`;
}
