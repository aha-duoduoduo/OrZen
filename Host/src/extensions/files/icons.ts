import { open, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

/// A picture in a project that may be its own mark, best first: the app draws the first that
/// makes a clear one-color shape.
export interface IconCandidate {
  path: string;
  mimeType: string;
  size: number;
  modifiedAt: string;
}

/// Where the icon the user chose lives, relative to the project: drawn before anything else.
export const OWN_ICON = '.orzen/icon.svg';
const LIMIT = 3;
const THRESHOLD = 30;
const MAX_DEPTH = 3;
const MAX_FOLDERS = 400;
const MAX_SVG_BYTES = 200 * 1024;
const MAX_PNG_BYTES = 4 * 1024 * 1024;
const MIME: Record<string, string> = { '.svg': 'image/svg+xml', '.png': 'image/png' };
// An app icon's pictures: an Xcode asset catalog's, or the folder `iconutil` makes an .icns from.
const ICON_SET = /\.(appiconset|iconset)$/i;

// Folders whose pictures belong to something else: dependencies and builds, other projects kept
// for reference or research, tests, evidence and scratch work.
const FOREIGN_FOLDERS = new Set([
  'node_modules', 'dist', 'out', 'target', 'vendor', 'pods', 'deriveddata', 'deriveddata.noindex', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', 'coverage', '.build', '.cache', 'tmp', 'temp', 'third_party', 'thirdparty', 'deps', 'references', 'reference',
  'refs', 'research', 'upstream', 'sources', 'examples', 'example', 'samples', 'sample', 'demo', 'demos', 'fixtures', 'test',
  'tests', '__tests__', 'spec', 'evidence', 'artifacts', 'work', 'screenshots', 'snapshots', 'backup', 'backups', 'archive',
  'old', 'legacy', 'playground', '参考', '截图', '备份'
]);
// Folders that only sort a project's own files; any other folder names a part of its own, or
// another thing, whose pictures are less likely the project's.
const PLAIN_FOLDERS = new Set([
  'assets', 'asset', 'images', 'image', 'img', 'icons', 'icon', 'logo', 'logos', 'brand', 'branding', 'media', 'static', 'public',
  'resources', 'resource', 'res', 'docs', 'doc', 'design', 'src', 'app', 'apps', 'web', 'www', 'site', 'client', 'frontend', 'ui',
  'server', 'packages', 'electron', 'extension', 'src-tauri', 'build', 'bin', 'mac', 'macos', 'ios', 'mobile', 'desktop', '.github',
  'graphics', 'art', 'artwork'
]);
const FOLDER_BONUS: Record<string, number> = { brand: 25, branding: 25, logo: 25, logos: 25, '.github': 15, assets: 10, images: 10, img: 10, icons: 10, icon: 10, public: 10, static: 10, media: 10, docs: 5 };
// Other makers' marks that templates and docs carry.
const FOREIGN_MARKS = /^(vite|react|vue|svelte|next|nuxt|vercel|netlify|angular|typescript|javascript|tauri|electron|node|nodejs|deno|bun|github|gitlab|docker|npm|pnpm|yarn|apple|google|android|windows|linux|chrome|firefox|safari|edge|discord|slack|telegram|twitter|x|facebook|wechat|cloudflare|rust|go|python|swift|tailwind|figma|openai|claude|anthropic)$/i;
const DRAFTS = /(candidate|exploration|concept|preview|comparison|screenshot|screen-shot|demo|mock|draft|wip|sample|example|banner|cover|og-image|social|hero|placeholder|sprite|background|splash|reference)/i;
// Words a mark's file name may carry beside the mark itself.
const VARIANTS = new Set(['logo', 'icon', 'app', 'mark', 'symbol', 'emblem', 'glyph', 'favicon', 'brand', 'dark', 'light', 'white', 'black', 'mono', 'color', 'colour', 'small', 'large', 'big', 'mini', 'full', 'text', 'square', 'round', 'rounded', 'circle', 'transparent', 'horizontal', 'vertical', 'stacked', 'sm', 'md', 'lg', 'xl', 'hd', 'hq', 'ink', 'paper', 'template', 'master', 'main', 'default', 'primary', 'alt', 'inverse', 'inverted', 'negative', 'touch', 'mask', 'only', 'outline', 'filled', 'solid', 'flat', 'simple', 'plain', 'shape', 'cropped', 'crop', 'trimmed', 'final', 'new', 'tray', 'menu', 'bar', 'status', 'mac', 'ios', 'web', 'apple', 'android', 'chrome', 'maskable', 'active']);

/// The pictures in a project folder most likely to be its own mark, best first; none for a
/// folder that holds everything rather than a project (home, the temporary folder). `name` is the
/// one the apps give the project, when it goes by another than its folder's.
export async function projectIcons(root: string, home: string, name?: string): Promise<IconCandidate[]> {
  const temporary = await Promise.all([tmpdir(), '/tmp'].map(path => realpath(path).catch(() => path)));
  if (root === home || root === sep || temporary.includes(root)) return [];
  const names = [tokens(basename(root)), ...(name ? [tokens(name)] : [])];
  const scored = new Map<string, number>();
  const consider = async (path: string, bonus: number) => {
    const score = await rate(root, path, names, bonus);
    if (score !== null) scored.set(path, Math.max(score, scored.get(path) ?? -Infinity));
  };
  // The README's first picture is most often the logo; its second, as often something else.
  for (const [index, path] of (await readmeImages(root)).entries()) await consider(path, index === 0 ? 100 : 40);
  for (const path of await walk(root)) await consider(path, 0);
  const best = [...scored].filter(([, score]) => score >= THRESHOLD).sort((a, b) => b[1] - a[1]).slice(0, LIMIT).map(([path]) => path);
  const own = join(root, OWN_ICON);
  if (await stat(own).then(info => info.isFile(), () => false)) best.unshift(own);
  return Promise.all(best.map(async path => {
    const info = await stat(path);
    return { path, mimeType: MIME[extname(path).toLowerCase()]!, size: info.size, modifiedAt: info.mtime.toISOString() };
  }));
}

/// How likely the picture is the project's own mark, or null when it cannot be: another maker's
/// mark, a draft or a screenshot, a picture with nothing see-through not named as a mark, a wide
/// wordmark.
async function rate(root: string, path: string, names: string[][], bonus: number): Promise<number | null> {
  const extension = extname(path).toLowerCase();
  if (!MIME[extension]) return null;
  const folders = relative(root, dirname(path)).split(sep).filter(Boolean);
  if (folders.some(folder => FOREIGN_FOLDERS.has(folder.toLowerCase()))) return null;
  const stem = basename(path, extname(path));
  if (DRAFTS.test(stem)) return null;
  const words = tokens(stem);
  if (FOREIGN_MARKS.test(stem) || (words.length === 1 && FOREIGN_MARKS.test(words[0]!))) return null;
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size > (extension === '.svg' ? MAX_SVG_BYTES : MAX_PNG_BYTES)) return null;
  // An app icon is the mark the project ships, as a brand folder's is. Its pictures are named for
  // their sizes and platforms, and an iPhone's is opaque: the system rounds it.
  const iconSet = folders.some(folder => ICON_SET.test(folder));
  const keyword = /logo/i.test(stem) ? 40 : /(mark|symbol|emblem|glyph)/i.test(stem) ? 30 : /icon/i.test(stem) ? 25 : /favicon/i.test(stem) ? 15 : 0;
  const shape = extension === '.svg' ? await svgShape(path) : await pngShape(path);
  // A picture with nothing see-through is a photo or a screenshot, unless it is named as a mark:
  // a logo may be drawn on its own background. One that is see-through is likelier the mark.
  if (!shape || (shape.opaque && !iconSet && !keyword)) return null;

  let score = bonus;
  // Named for the project, or for something else: “waffo-logo” is another maker's.
  const named = words.filter(word => !VARIANTS.has(word) && !/^\d+x?\d*$/.test(word));
  const joined = words.join('');
  score += Math.max(...names.map(project => {
    const own = project.join('');
    if (own.length >= 3 && joined.includes(own)) return 60;
    if (named.filter(word => project.includes(word)).length >= 2) return 40;
    if (named.some(word => word.length >= 4 && project.includes(word))) return 20;
    return named.length > 0 && !iconSet ? -50 : 0;
  }));
  const inMarkFolder = iconSet || folders.some(folder => /^(logo|logos|brand|branding|icon|icons)$/i.test(folder)) ? 25 : 0;
  score += Math.max(keyword, inMarkFolder);
  score += Math.max(iconSet ? FOLDER_BONUS.brand! : 0, ...folders.map(folder => FOLDER_BONUS[folder.toLowerCase()] ?? 0));
  // Deeper is less likely; a folder that names something else, much less.
  for (const folder of folders) score -= PLAIN_FOLDERS.has(folder.toLowerCase()) || folder.endsWith('.xcassets') || ICON_SET.test(folder) ? 3 : 25;
  if (shape.opaque && !iconSet) score -= 15;
  if (extension === '.svg') score += shape.template ? 25 : 10;
  if (/template/i.test(stem)) score += 15;
  if (shape.width && shape.height) score += Math.min(10, Math.max(0, Math.log2(Math.max(shape.width, shape.height) / 16) * 2));
  return score;
}

/// The first two local pictures the README shows: a project's logo is usually the first.
async function readmeImages(root: string): Promise<string[]> {
  const names = await readdir(root).catch(() => [] as string[]);
  const readme = names.find(name => /^readme\.md$/i.test(name));
  if (!readme) return [];
  const text = await readHead(join(root, readme), 8192);
  const found: string[] = [];
  for (const match of text.matchAll(/<img[^>]*\ssrc=["']([^"']+)["']|!\[[^\]]*\]\(\s*<?([^)\s>]+)/gi)) {
    const source = (match[1] ?? match[2] ?? '').split(/[?#]/)[0]!;
    if (!source || /^[a-z]+:/i.test(source) || source.startsWith('//')) continue;
    const path = source.startsWith('/') ? join(root, source) : resolve(root, source);
    if (!path.startsWith(root + sep)) continue;
    found.push(path);
    if (found.length === 2) break;
  }
  return found;
}

/// The SVG and PNG files a few folders deep, past the folders that hold other things. An asset
/// catalog and its app icons count no deeper than the folder holding them, which in an Xcode
/// project is often already a few down (`Apps/Mac/Assets.xcassets/AppIcon.appiconset`); an app
/// icon's pictures are one picture at many sizes, its largest stands for them.
async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [{ folder: root, depth: 0 }];
  for (let index = 0; index < queue.length && index < MAX_FOLDERS; index++) {
    const { folder, depth } = queue[index]!;
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    let pictures: string[] = [];
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if ((lower.startsWith('.') && lower !== '.github') || FOREIGN_FOLDERS.has(lower)) continue;
        const next = lower.endsWith('.xcassets') || ICON_SET.test(lower) ? depth : depth + 1;
        if (next <= MAX_DEPTH) queue.push({ folder: join(folder, entry.name), depth: next });
      } else if (entry.isFile() && MIME[extname(lower)]) {
        pictures.push(join(folder, entry.name));
      }
    }
    if (ICON_SET.test(folder) && pictures.length > 1) {
      const sizes = await Promise.all(pictures.map(path => stat(path).then(info => info.size, () => 0)));
      pictures = [pictures[sizes.indexOf(Math.max(...sizes))]!];
    }
    files.push(...pictures);
  }
  return files;
}

/// A PNG's size, when it is not a wide banner, and whether it has nothing see-through (no alpha
/// channel or transparent color).
async function pngShape(path: string): Promise<{ width: number; height: number; opaque: boolean; template?: boolean } | null> {
  const head = await readBytes(path, 65536);
  if (head.length < 33 || head.readUInt32BE(0) !== 0x89504e47) return null;
  const width = head.readUInt32BE(16), height = head.readUInt32BE(20), color = head[25]!;
  if (width < 16 || height < 16 || Math.max(width, height) / Math.min(width, height) > 2.5) return null;
  if (color === 4 || color === 6) return { width, height, opaque: false };
  // Gray, color or palette pictures are see-through only with a transparency chunk before the pixels.
  for (let offset = 8; offset + 8 <= head.length;) {
    const length = head.readUInt32BE(offset), type = head.toString('latin1', offset + 4, offset + 8);
    if (type === 'tRNS') return { width, height, opaque: false };
    if (type === 'IDAT') break;
    offset += 12 + length;
  }
  return { width, height, opaque: true };
}

/// An SVG's proportions from its view box or size, when it is not a wide wordmark; `template`
/// when it is filled with `currentColor`, drawn to take any one color.
async function svgShape(path: string): Promise<{ width?: number; height?: number; opaque: false; template: boolean } | null> {
  const text = await readHead(path, 4096);
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const template = /currentColor/.test(text);
  const box = /viewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  const width = Number(box?.[1] ?? /\swidth=["']([\d.]+)/i.exec(tag)?.[1]);
  const height = Number(box?.[2] ?? /\sheight=["']([\d.]+)/i.exec(tag)?.[1]);
  if (width > 0 && height > 0) {
    if (Math.max(width, height) / Math.min(width, height) > 2.5) return null;
    return { width, height, opaque: false, template };
  }
  return { opaque: false, template };
}

/// A name's words, lowercased: split at anything but letters and digits, and where a lowercase
/// letter meets an uppercase one.
function tokens(name: string): string[] {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9一-鿿]+/).filter(Boolean);
}

async function readHead(path: string, bytes: number): Promise<string> {
  return (await readBytes(path, bytes)).toString('utf8');
}

async function readBytes(path: string, bytes: number): Promise<Buffer> {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return Buffer.alloc(0);
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
