import { extname } from 'node:path';

/// The most a copy of something an agent showed takes; what is larger stays only where it is.
export const MAX_KEPT_BYTES = 200 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.heic': 'image/heic', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.aiff': 'audio/aiff', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.zip': 'application/zip'
};

/// What a file's extension says it is.
export function mimeType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/// What an app shows as a picture, a video, a sound or a document page, not only as a file.
export function isMedia(path: string): boolean {
  const type = mimeType(path);
  return type.startsWith('image/') || type.startsWith('video/') || type.startsWith('audio/') || type === 'application/pdf';
}

/// Markdown as a line of text reads it: what an image shows, by its name, and not where it is.
export function withoutImagePaths(text: string): string {
  return text.replace(/!\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g, (_all, alt: string, bracketed?: string, plain?: string) =>
    alt || (bracketed ?? plain ?? '').split('/').pop() || '');
}
