// A stand-in for `ucu requests` (UCU's documentation), for trying the apps against a Host with no
// UCU of its own: it repeats the lines added to the events file, writes each command it reads to
// the commands file, and answers each as the replies file says.
//   node fake-ucu.mjs <events> <commands> <replies> requests --env ...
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
