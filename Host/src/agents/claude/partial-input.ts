/// A tool call's input while the model still writes it: the API sends it as pieces of JSON, the
/// short fields first as a rule (a file's path, a command) and the long ones after (the file's
/// whole text). The fields already whole are read as they come, so a step can say what it works
/// on long before the input ends.
export class PartialInput {
  #json = '';
  /// Where the next field starts, and the fields read before it.
  #at = 0;
  #fields: Record<string, unknown> = {};
  /// A field longer than this still coming is not waited for: what follows it is read at the end.
  static readonly longest = 4000;
  #done = false;

  /// Adds a piece; the fields whole so far when one more became whole, else null.
  add(piece: string): Record<string, unknown> | null {
    if (this.#done) return null;
    this.#json += piece;
    const before = Object.keys(this.#fields).length;
    this.#read();
    return Object.keys(this.#fields).length > before ? { ...this.#fields } : null;
  }

  /// Reads whole top-level fields from where the last one ended: strings closed, numbers and
  /// literals followed by a comma or the end; objects and arrays are passed over, read whole only
  /// in the complete input.
  #read(): void {
    const json = this.#json;
    let at = this.#at;
    const space = () => { while (at < json.length && ' \n\r\t'.includes(json[at]!)) at++; };
    if (at === 0) {
      space();
      if (json[at] !== '{') return;
      at++;
      this.#at = at;
    }
    while (true) {
      space();
      if (json[at] === ',') { at++; space(); }
      if (at >= json.length || json[at] === '}') return;
      const start = at;
      const key = stringEnd(json, at);
      if (key === null) return;
      at = key;
      space();
      if (json[at] !== ':') return;
      at++;
      space();
      if (at >= json.length) return;
      const valueStart = at;
      let end: number | null;
      if (json[at] === '"') end = stringEnd(json, at);
      else if (json[at] === '{' || json[at] === '[') end = nestedEnd(json, at);
      else end = literalEnd(json, at);
      if (end === null) {
        if (json.length - valueStart > PartialInput.longest) this.#done = true;
        return;
      }
      const name = JSON.parse(json.slice(start, key)) as string;
      if (json[valueStart] !== '{' && json[valueStart] !== '[') {
        try { this.#fields[name] = JSON.parse(json.slice(valueStart, end)); } catch { this.#done = true; return; }
      }
      at = end;
      this.#at = at;
    }
  }
}

/// Past a string's closing quote, from its opening one; null while it is still open.
function stringEnd(json: string, at: number): number | null {
  if (json[at] !== '"') return null;
  for (let i = at + 1; i < json.length; i++) {
    if (json[i] === '\\') { i++; continue; }
    if (json[i] === '"') return i + 1;
  }
  return null;
}

/// Past an object's or an array's end, strings inside it skipped; null while it is still open.
function nestedEnd(json: string, at: number): number | null {
  let depth = 0;
  for (let i = at; i < json.length; i++) {
    const char = json[i];
    if (char === '"') {
      const end = stringEnd(json, i);
      if (end === null) return null;
      i = end - 1;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if (char === '}' || char === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

/// A number or a literal's end, once a comma or the object's end follows it; null before.
function literalEnd(json: string, at: number): number | null {
  for (let i = at; i < json.length; i++) {
    if (json[i] === ',' || json[i] === '}' || ' \n\r\t'.includes(json[i]!)) return i;
  }
  return null;
}
