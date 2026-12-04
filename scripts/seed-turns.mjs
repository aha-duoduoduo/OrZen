// Gives a conversation many more turns, fast, for measuring long conversations: on the stand-in Pi
// (Host/test/fake-pi.ts), every other turn a table answer and the others several tool calls and a
// paragraph, each answer arriving whole. One connection, each turn sent once the last is over.
// ORZEN_SEED_IMAGE=<picture file> makes every tenth turn's answer that picture instead.
//   ORZEN_PORT=… ORZEN_TOKEN=… node scripts/seed-turns.mjs <conversation id> <turns>
import { createRequire } from 'node:module';

const require = createRequire(new URL('../Host/package.json', import.meta.url));
const WebSocket = require('ws');
const [conversationId, turns] = [process.argv[2], Number(process.argv[3])];
if (!conversationId || !turns) {
  console.error('用法：node scripts/seed-turns.mjs <对话编号> <轮数>');
  process.exit(64);
}
const socket = new WebSocket(`ws://127.0.0.1:${process.env.ORZEN_PORT}/v2/socket`, { headers: { authorization: `Bearer ${process.env.ORZEN_TOKEN}` } });
let next = 1;
const waiting = new Map();
socket.on('message', raw => {
  const message = JSON.parse(String(raw));
  if (message.id != null) waiting.get(message.id)?.(message);
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = next++;
  waiting.set(id, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
  socket.send(JSON.stringify({ id, method, params }));
});
const idle = async () => {
  for (;;) {
    const opened = await call('conversation.open', { id: conversationId, limit: 1 });
    if (opened.conversation.status === 'idle') return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
};
socket.on('open', async () => {
  await idle();
  for (let turn = 1; turn <= turns; turn++) {
    const text = process.env.ORZEN_SEED_IMAGE && turn % 10 === 0 ? `一次说完 回话：![图](${process.env.ORZEN_SEED_IMAGE})`
      : turn % 2 ? `表格回答 一次说完 第 ${turn} 轮`
      : `几个工具 一次说完 回话：第 ${turn} 轮测试回答，一段用来撑开行高的文字，包含若干无意义的测试内容与说明。`;
    await call('message.send', { requestId: `seed-${conversationId}-${turn}`, conversationId, text });
    await new Promise(resolve => setTimeout(resolve, 30));
    await idle();
  }
  socket.close();
});
