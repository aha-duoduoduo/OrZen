// The last step of a one-line install (src/server/machines/install.ts): once the new Host runs and
// its tunnel serves, tells the machine that gave the command where it answers and its owner token,
// so an app connected there adds and enrolls it. Uses no package: it runs from the downloaded copy.
//   node install-join.ts --port=8765 --token-file="$HOME/.config/orzen-host/token" --to=http://127.0.0.1:4xxxx --ticket=… --relay=host:port…
// With --check (start.sh of install-detached.sh) it only waits for the Host and its tunnel and
// says whether it is connected and its name.
// Each value joined by "=": a ticket may start with "-", which parseArgs takes for an option.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export function parseJoinArgs(args: string[] = process.argv.slice(2)) {
  return parseArgs({
    args,
    options: {
      port: { type: 'string' },
      'token-file': { type: 'string' },
      to: { type: 'string' },
      ticket: { type: 'string' },
      relay: { type: 'string' },
      check: { type: 'boolean' }
    }
  }).values;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const values = parseJoinArgs();
  const port = values.port ?? '8765';
  const deadline = Date.now() + 180_000;

  let token = '';
  while (Date.now() < deadline) {
    token = (() => { try { return readFileSync(values['token-file']!, 'utf8').trim(); } catch { return ''; } })();
    const healthy = await fetch(`http://127.0.0.1:${port}/healthz`).then(response => response.ok, () => false);
    if (token && healthy) break;
    await sleep(1_000);
  }
  if (!token) fail('新的 Host 没有启动');

  const socket = new WebSocket(`ws://127.0.0.1:${port}/v2/socket?token=${encodeURIComponent(token)}`);
  const waiting = new Map<number, (message: any) => void>();
  let next = 1;
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id != null) waiting.get(message.id)?.(message);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('连不上新的 Host')), { once: true });
  }).catch(error => fail(error.message));
  const call = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    const id = next++;
    waiting.set(id, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
    socket.send(JSON.stringify({ id, method, params }));
  });

  const hello = await call('hello', { client: 'install' });
  if (values.check) {
    let serving = false;
    while (!serving && Date.now() < deadline) {
      serving = (await call('tunnel.status').catch(() => null))?.state === 'serving';
      if (!serving) await sleep(2_000);
    }
    socket.close();
    if (!serving) fail(`没有连上：${hello.host.name} 的隧道没有启动`);
    console.log(`已连上：${hello.host.name}`);
    return;
  }
  const relay = values.relay ?? '';
  if (relay) await call('extensions.configure', { name: 'tunnel', values: { relay } });
  let route: string | null = null;
  while (!route && Date.now() < deadline) {
    const status = await call('tunnel.status').catch(() => null);
    route = status?.state === 'serving' && status.relay === relay ? status.route : null;
    if (!route) await sleep(2_000);
  }
  socket.close();
  if (!route) fail('新 Host 的隧道没有启动');

  const response = await fetch(`${values.to}/v2/install/joined`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${values.ticket}` },
    body: JSON.stringify({ hostId: hello.host.id, name: hello.host.name, routes: [route], token })
  });
  if (!response.ok) {
    const text = await response.text();
    let said = text.slice(0, 200);
    try { said = String(JSON.parse(text).error ?? said); } catch {}
    fail(`那台 Mac 没有接受：${said}`);
  }
}

if (isMain()) await main();
