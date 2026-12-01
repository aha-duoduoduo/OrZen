// Stands in for the translation plugin's OpenAI-compatible service in the phone's UI tests
// (`scripts/ios-ui-test.sh … test41Translate`): Chat Completions only, each paragraph of a request
// answered with Chinese of about its height, a request a while after it came, some later than
// others, as a model's are. Prints the port it listens on.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const SEPARATOR = '\n\n%%\n\n';
const WORDS = '这是一段用来检查改写动画的中文译文，高度和原文不同，';

/// Chinese for one paragraph, after its first English word to tell it by: shorter than the
/// English, as translations are, never empty.
function chinese(paragraph: string): string {
  const length = Math.max(12, Math.round(paragraph.length * 0.3));
  return `${paragraph.match(/[A-Za-z]+/)?.[0] ?? ''}：` + WORDS.repeat(Math.ceil(length / WORDS.length)).slice(0, length) + '。';
}

const server = createServer((request, response) => {
  let raw = '';
  request.on('data', chunk => { raw += chunk; });
  request.on('end', () => {
    const text: string = JSON.parse(raw).messages?.at(-1)?.content ?? '';
    const reply = text.split(SEPARATOR).map(chinese).join(SEPARATOR);
    setTimeout(() => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    }, 700 + Math.random() * 1600);
  });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${(server.address() as AddressInfo).port}\n`));
