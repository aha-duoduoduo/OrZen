/// A message that starts with `/name`: the command and what follows it.
export function parseCommand(text: string): { name: string; rest: string } | null {
  const match = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1]!, rest: (match[2] ?? '').trim() } : null;
}
