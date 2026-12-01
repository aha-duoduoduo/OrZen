import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { replaceFile } from '../shared/files.ts';
import { OWN_ICON } from './icons.ts';

/// How OrZen draws the project's icon, as the app that checked it drew it: white is the mark.
export const OWN_MARK = '.orzen/icon-mark.png';

const MAX_BYTES = 200 * 1024;
/// What the phone's reader draws nothing of, or the Mac's and the phone's would draw differently.
const UNDRAWN = ['text', 'image', 'foreignObject', 'use', 'symbol', 'clipPath', 'mask', 'filter', 'linearGradient', 'radialGradient', 'pattern', 'style', 'script'];
const SHAPES = /<(path|rect|circle|ellipse|line|polygon|polyline)\b/;

/// Why the apps could not draw this SVG as the project's mark, or null.
export function svgProblem(text: string): string | null {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return 'This is not an SVG file.';
  const box = /viewBox=["']\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  if (!box) return 'The <svg> needs a viewBox.';
  const width = Number(box[3]), height = Number(box[4]);
  if (!(width > 0) || !(height > 0) || Math.max(width, height) / Math.min(width, height) > 1.25) return 'The viewBox must be about square.';
  const undrawn = UNDRAWN.filter(name => new RegExp(`<${name}\\b`, 'i').test(text));
  if (undrawn.length) return `Remove ${undrawn.map(name => `<${name}>`).join(', ')}: draw it with plain shapes.`;
  if (!SHAPES.test(text)) return 'It has no shapes.';
  return null;
}

/// The SVG to make a project's icon, or what is wrong with it before any app tries to draw it.
export async function readIcon(source: string): Promise<{ text: string } | { problem: string }> {
  const info = await stat(source).catch(() => null);
  if (!info?.isFile()) return { problem: `There is no file at ${source}.` };
  if (info.size > MAX_BYTES) return { problem: 'The SVG is over 200 KB: simplify it.' };
  const text = await readFile(source, 'utf8');
  const problem = svgProblem(text);
  return problem ? { problem } : { text };
}

/// Puts the SVG where the apps look first, replacing what is there, and the mark an app drew of it
/// beside it, for the agent to look at.
export async function keepIcon(project: string, text: string, mark: Buffer | null): Promise<void> {
  const target = join(project, OWN_ICON);
  await mkdir(dirname(target), { recursive: true });
  await replaceFile(target, text);
  if (mark) await replaceFile(join(project, OWN_MARK), mark);
}

