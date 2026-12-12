// A stand-in in front of a temporary Host, for trying the apps' Host updates (全部更新) without
// updating any Host (scripts/update-hosts.sh). It passes everything through, and says the Host
// runs under its launcher and is behind (hello's `updates`, `latest`, the version); it answers
// host.update with an ID of its own and logs it, and host.updateStatus as the mode has it:
//   normal   stages for the seconds given, is away 6 seconds to switch, and comes back on the new
//            version, its hello saying the update was committed
//   drop     goes away 4 seconds into the update and does not come back, as a host losing its
//            network or shut down while it updates
//   updated  is on the new version already and says the update was committed, as a host that
//            comes back after `drop`
//   nocommit as normal, but its version names no commit (“2.0.0-dev”) until it updates, as a
//            server installed by the one-line command before 2026-12-09
//   same     another Mac still on OrZen 0.1: does not say where its source is (no host.latest, so
//            the apps find it short of methods too), and comes back on the version it had, its
//            hello saying an update to it was committed
//   carried  another Mac whose OrZen is older than this one's: says its source is at the version
//            it runs
// It refuses the agents' updates, which would install them on this Mac.
//   node fake-update.mjs <listen port> <Host port> <name> normal|drop|updated|nocommit|same|carried [staging seconds]
import { createServer, request } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const [listen, target, name, mode, stagingSeconds = '3'] = process.argv.slice(2);
const LATEST = { commit: 'feedbee1', date: '2026-12-04' };
const OLD = { commit: '01dc0de1', date: '2026-12-01' };
/// Where the Host says its own source is; null for a Host that does not say.
const source = mode === 'same' ? null : mode === 'carried' ? OLD : LATEST;
const after = mode === 'same' ? OLD : LATEST;
const id = `update-${name}`;
const log = (...words) => console.log(new Date().toISOString().slice(11, 19), name, ...words);
let updateAt = null;
let updated = mode === 'updated';
let away = false;
const sockets = new Set();

// The app asks /healthz which Host an address reaches before it connects again; away, nothing
// answers, as with no network.
const server = createServer((req, res) => {
  if (away) return req.socket.destroy();
  const upstream = request({ host: '127.0.0.1', port: Number(target), path: req.url, method: req.method, headers: req.headers }, reply => {
    res.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (away) return socket.destroy();
  wss.handleUpgrade(req, socket, head, client => {
    sockets.add(client);
    const upstream = new WebSocket(`ws://127.0.0.1:${target}/v2/socket`, { headers: { authorization: req.headers.authorization ?? '' } });
    const early = [];
    const hellos = new Set();
    const toUpstream = data => upstream.readyState === WebSocket.OPEN ? upstream.send(data) : early.push(data);
    upstream.on('open', () => { for (const data of early.splice(0)) upstream.send(data); });
    upstream.on('close', () => client.close());
    client.on('close', () => { sockets.delete(client); upstream.close(); });
    client.on('message', (raw, binary) => {
      if (binary) return toUpstream(raw);
      const message = JSON.parse(String(raw));
      const answer = result => client.send(JSON.stringify({ id: message.id, result }));
      if (message.method === 'host.update') {
        updateAt = Date.now();
        log('host.update');
        return answer({ id });
      }
      if (message.method === 'host.updateStatus') {
        const staging = updateAt !== null && !updated;
        return answer(staging ? { id, status: 'staging', step: '下载新版本' } : { id: null, status: 'idle' });
      }
      if (message.method === 'host.latest') return answer({ latest: source });
      if (message.method?.startsWith('agent-updates.')) {
        return client.send(JSON.stringify({ id: message.id, error: { code: 'not_found', message: '测试里不更新 Agent' } }));
      }
      if (message.method === 'hello') hellos.add(message.id);
      toUpstream(String(raw));
    });
    upstream.on('message', (raw, binary) => {
      if (binary) return client.send(raw);
      const message = JSON.parse(String(raw));
      if (hellos.delete(message.id) && message.result) {
        Object.assign(message.result, {
          updates: true, latest: source,
          update: updated ? { id, from: `20261201-120000-${OLD.commit}`, to: `20261204-120000-${after.commit}`, result: 'committed' } : null
        });
        message.result.host.version = updated ? `2.0.0 (${after.commit}, ${after.date})` : mode === 'nocommit' ? '2.0.0-dev' : `2.0.0 (${OLD.commit}, ${OLD.date})`;
        for (const method of ['host.update', 'host.updateStatus', 'host.latest']) {
          if (!message.result.methods.includes(method)) message.result.methods.push(method);
        }
        if (mode === 'same') message.result.methods = message.result.methods.filter(method => method !== 'host.latest');
      }
      client.send(JSON.stringify(message));
    });
  });
});

const goAway = () => {
  away = true;
  for (const socket of sockets) socket.terminate();
};
server.listen(Number(listen), '127.0.0.1', () => log('listening', listen, '→', target, mode));
setInterval(() => {
  if (away || updated || updateAt === null) return;
  if (mode === 'drop' && Date.now() - updateAt > 4000) {
    log('gone');
    goAway();
  }
  if (['normal', 'nocommit', 'same'].includes(mode) && Date.now() - updateAt > Number(stagingSeconds) * 1000) {
    log('switching');
    goAway();
    setTimeout(() => { away = false; updated = true; log('back, updated'); }, 6000);
  }
}, 500);
