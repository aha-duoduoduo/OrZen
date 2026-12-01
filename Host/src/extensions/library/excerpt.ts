/// Readable context around the match. Markdown-only matches retain source context so a URL or
/// formatting query never produces a result whose excerpt appears unrelated to the query.
export function searchExcerpt(source: string, query: string): string {
  const plain = readable(source).replace(/\s+/g, ' ').trim();
  const words = query.replace(/\s+/g, ' ');
  if (plain.toLocaleLowerCase().includes(words.toLocaleLowerCase())) return around(plain, words);
  return around(source.replace(/\s+/g, ' '), words);
}

function around(text: string, query: string): string {
  const match = Math.max(0, text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()));
  let start = Math.max(0, match - 55);
  let end = Math.min(text.length, Math.max(start + 180, match + query.length + 55));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!)) start -= 1;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end += 1;
  return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function readable(source: string): string {
  let fence: { character: string; length: number } | undefined;
  return source.split(/\r?\n/).map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1]![0] === fence.character && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
        fence = undefined;
        return '';
      }
      return line;
    }
    if (marker) { fence = { character: marker[1]![0]!, length: marker[1]!.length }; return ''; }
    // Indented code is literal too; stripping emphasis here would change code identifiers.
    if (/^( {4}|\t)/.test(line)) return line;
    if (/^ {0,3}\[[^\]]+\]:\s*\S/.test(line) || /^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*=+\s*$/.test(line)) return '';
    return inline(line.replace(/^ {0,3}(?:>\s*)+/, '')
      .replace(/^ {0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '')
      .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, ''));
  }).join(' ');
}

function inline(line: string): string {
  const literals: string[] = [];
  const keep = (text: string) => `\u0000${literals.push(text) - 1}\u0000`;
  let result = line.replace(/(`+)(.*?)\1/g, (_all, _ticks, text: string) => keep(text))
    .replace(/\\([\\`*{}[\]()#+.!_>~-])/g, (_all, character: string) => keep(character));
  // Link destinations end at their balanced parenthesis, file paths with spaces included. Each
  // parenthesis is paired in one pass: scanning on from every unclosed `[x](` took time growing
  // with the square of the line.
  const closing = new Map<number, number>();
  const open: number[] = [];
  for (let at = 0; at < result.length; at += 1) {
    if (result[at] === '\\') { at += 1; continue; }
    if (result[at] === '(') open.push(at);
    else if (result[at] === ')' && open.length) closing.set(open.pop()!, at);
  }
  const links = /!?\[([^\]]*)\]\(/g;
  let cursor = 0;
  let linked = '';
  let link: RegExpExecArray | null;
  while ((link = links.exec(result))) {
    const end = closing.get(links.lastIndex - 1);
    if (end === undefined) continue;
    // The text as it is: its code and escapes are already kept aside, and the steps below
    // read its emphasis with the rest of the line.
    linked += result.slice(cursor, link.index) + link[1]!;
    cursor = end + 1;
    links.lastIndex = end + 1;
  }
  result = linked + result.slice(cursor);
  result = result.replace(/!?\[([^\]]*)\]\s*\[[^\]]*\]/g, '$1')
    .replace(/<(https?:\/\/[^>]+|mailto:[^>]+)>/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '$1')
    .replace(/(?<![\w_])_([^_]+)_(?![\w_])/g, '$1');
  return result.replace(/\u0000(\d+)\u0000/g, (_all, index: string) => literals[Number(index)] ?? '');
}
