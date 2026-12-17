import { isMedia } from '../../contracts/media-types.ts';

const IMAGE = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g;
const PREFIX = String.raw`^\s*(?:(?:[-*+]|\d+\.)\s+)?(?:[^\s\`\[\]()]{1,24}[:：]\s*)?`;
const LINK = new RegExp(PREFIX + String.raw`\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)\s*$`);
const CODE = new RegExp(PREFIX + String.raw`\`([^\`\n]+)\`\s*$`);
const BARE = new RegExp(PREFIX + String.raw`([^\s\`\[\]()]+)\s*$`);

export function mediaSources(text: string): string[] {
  const found = new Set<string>();
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (marker) {
      if (fence === null) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const images = [...line.matchAll(IMAGE)];
    for (const image of images) found.add((image[1] ?? image[2])!);
    if (images.length) continue;
    const link = LINK.exec(line);
    const named = link ? (link[1] ?? link[2]) : CODE.exec(line)?.[1] ?? BARE.exec(line)?.[1];
    if (named && isMedia(named)) found.add(named);
  }
  return [...found];
}
