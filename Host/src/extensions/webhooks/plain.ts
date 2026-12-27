/// An agent's markdown as a notification shows it, which draws no formatting: the marks left out,
/// a line for each line with text. Headings, quotes, list bullets (numbers stay), bold, italics,
/// struck text, code and its fences, a table's bars and rule; a link is its text, an image nothing.
/// The Mac does the same, rule for rule, for its own (`OrZenKit/Sources/OrZenKit/AttentionText.swift`):
/// change both.
///
/// Stars and underscores that are the text itself stay: in code, in addresses and file names
/// (`src/**/*.ts`, `__init__`), and in sums (`2**10`, `长*宽*高`), which is why italics between
/// letters on both sides keep theirs.
///
/// `cut`: the text was cut short before it came, so marks opened near its end were never closed.
export function plain(markdown: string, { cut = false }: { cut?: boolean } = {}): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const mark = /^[\s>]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = null;
      else kept.push(line.trim());
      return;
    }
    if (mark && !mark[2]!.includes('`')) {
      fence = mark[1]!;
      return;
    }
    if (TABLE_RULE.test(line) || RULE.test(line)) return;
    const inTable = /^\s*\|.*\|/.test(line) || line.includes('|') && tableAround(lines, index);
    kept.push(plainLine(line, inTable, cut && index === lines.length - 1));
  });
  return kept.filter(Boolean).join('\n');
}

const TABLE_RULE = /^[\s>]*(?=.*\|)(?=.*-)[|:\s-]+$/;
const RULE = /^\s*(?:([-*_])(?:\s*\1){2,}|={2,})\s*$/;

function tableAround(lines: string[], index: number): boolean {
  if (TABLE_RULE.test(lines[index + 1] ?? '')) return true;
  for (let above = index - 1; above >= 0 && lines[above]!.includes('|'); above--) if (TABLE_RULE.test(lines[above]!)) return true;
  return false;
}

const ADDRESS = String.raw`\((?:<[^>]*>|(?:[^()]|\([^()]*\))*)\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]]*\]${ADDRESS}`, 'g');
const LINK = new RegExp(String.raw`\[((?:[^\[\]]|\[[^\[\]]*\])*)\]${ADDRESS}`, 'g');

const CUT_OPENING = new RegExp([
  String.raw`(?<![\w*/])\*{2,3}(?=[^\s*](?:(?!\*\*).)*$)`,
  String.raw`(?<![\p{L}\p{N}_*/)\]])\*(?=[^\s*./][^*]*$)`,
  String.raw`(?<![\p{L}\p{N}_/.])__(?=[^\s_](?:(?!__).)*$)`,
  String.raw`~~(?=\S(?:(?!~~).)*$)`,
  '`+(?=[^`]*$)'
].join('|'), 'gu');

function plainLine(line: string, inTable: boolean, cut: boolean): string {
  const aside: string[] = [];
  const keep = (text: string) => `\u0000${aside.push(text) - 1}\u0000`;

  let text = line.trim()
    .replace(/^(?:>\s?)+/, '')
    .replace(/^\s*[-*+](?:\s+|$)/, '')
    .replace(/^#{1,6}(?:\s+|$)(.*?)(?:\s+#+)?$/, '$1');
  text = text
    .replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, _mark: string, code: string) => keep(code.trim()))
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (_, character: string) => keep(character))
    .replace(IMAGE, '');
  if (cut) text = text.replace(/!\[[^\]]*(?:\]\([^)]*)?$/, '').replace(/\[([^[\]]*)(?:\]\([^)]*)?$/, '$1');
  text = text
    .replace(LINK, '$1')
    .replace(/<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/https?:\/\/[^\s*<>()（）【】“”、，。；]+/g, keep)
    // A path pattern's `**/`, but not bold text that starts with a slash.
    .replace(/(?<![^\s、，（(“"'/])\*\*\/(?![^*\s]*\*\*(?!\/))/g, keep);
  if (inTable) text = text.split('|').map(cell => cell.trim()).filter(Boolean).join(' · ');

  text = text
    .replace(/(?!(?<=[\w)])\*\*[\w(])(?<!(?<!\*)\/)\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(?<![\p{L}\p{N}_/.])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, (all, inner: string) => /^\w+$/.test(inner) ? all : inner)
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
    .replace(/(?<![\w*)\]/.])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![\w*.])/g, (all, inner: string, at: number, whole: string) =>
      /[\p{L}\p{N}]/u.test(whole[at - 1] ?? '') && /[\p{L}\p{N}]/u.test(whole[at + all.length] ?? '') ? all : inner)
    .replace(/(?<![\p{L}\p{N}_/.])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, '$1');
  if (cut) text = text.replace(/[*_~`]+$/, '').replace(CUT_OPENING, '');
  for (let round = 0; round < 2; round++) text = text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => aside[Number(index)] ?? '');
  return text.replace(/\s+/g, ' ').trim();
}
