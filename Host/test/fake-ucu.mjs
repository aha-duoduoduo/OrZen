import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [events, commands, replies] = process.argv.slice(2, 5);
let sent = 0;
setInterval(() => {
  const lines = existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean) : [];
  for (; sent < lines.length; sent += 1) process.stdout.write(lines[sent] + '\n');
}, 50);
process.stdin.setEncoding('utf8');
let rest = '';
process.stdin.on('data', chunk => {
  rest += chunk;
  const lines = rest.split('\n');
  rest = lines.pop();
  for (const line of lines) {
    appendFileSync(commands, line + '\n');
    const reply = existsSync(replies) ? JSON.parse(readFileSync(replies, 'utf8')) : { ok: true };
    process.stdout.write(JSON.stringify({ type: 'reply', id: JSON.parse(line).id, ...reply }) + '\n');
  }
});
process.stdin.on('end', () => process.exit(0));
