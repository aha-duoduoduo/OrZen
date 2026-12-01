// Calls the Host on this Mac with its owner token, as the Mac's settings do (another Host's by
// ORZEN_PORT and ORZEN_TOKEN): each argument is a
// JSON [method, params], called in order; each result is printed as one line of JSON (null for an
// error, which goes to stderr).
//   node scripts/host-call.mjs '["hello", {"client": "ui-test"}]' '["machines.state", {}]'
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { identity } from '../Host/src/identity.ts';

const require = createRequire(new URL('../Host/package.json', import.meta.url));
const WebSocket = require('ws');
const token = process.env.ORZEN_TOKEN ?? execFileSync('/usr/bin/security', ['find-generic-password', '-a', process.env.USER, '-s', identity.hostId, '-w']).toString().trim();
const socket = new WebSocket(`ws://127.0.0.1:${process.env.ORZEN_PORT ?? identity.port}/v2/socket`, { headers: { authorization: `Bearer ${token}` } });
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
socket.on('open', async () => {
  for (const argument of process.argv.slice(2)) {
    const [method, params] = JSON.parse(argument);
    try {
      console.log(JSON.stringify(await call(method, params) ?? null));
    } catch (error) {
      console.error(`${method}: ${error.message}`);
      console.log('null');
    }
  }
  socket.close();
});
