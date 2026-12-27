import type { Server } from 'node:http';
import type { Server as TlsServer } from 'node:https';
import type { Socket } from 'node:net';

const FIRST_BYTE_MS = 60_000;
const REFUSED_MS = 5_000;
const TLS_HANDSHAKE = 0x16;
const REFUSAL = JSON.stringify({ error: { code: 'version', message: 'OrZen 需要更新：这台主机只接受加密的连接。OrZen needs an update: this host takes encrypted connections only.' } });

/// One port for both: TLS from anywhere, and plain HTTP from this machine alone, where the Mac's app,
/// the agents' tools and the tunnel's end connect. Told apart by the first byte, which TLS always
/// starts with 0x16 and HTTP never. Plain from another machine gets no answer to what it asked,
/// not even this Host's id: an app from before it took TLS would hand its token over next.
export function front(plain: Server, tls: TlsServer): (socket: Socket) => void {
  return socket => {
    const drop = () => socket.destroy();
    socket.on('error', drop);
    socket.setTimeout(FIRST_BYTE_MS, drop);
    socket.once('readable', () => {
      const first = socket.read(1) as Buffer | null;
      if (!first) return drop();
      socket.unshift(first);
      socket.setTimeout(0);
      socket.off('timeout', drop);
      socket.off('error', drop);
      if (first[0] === TLS_HANDSHAKE) return void tls.emit('connection', socket);
      if (isHere(socket)) return void plain.emit('connection', socket);
      socket.on('error', drop);
      // One that never closes its side is cut off.
      setTimeout(drop, REFUSED_MS).unref();
      socket.resume();
      socket.end(`HTTP/1.1 426 Upgrade Required\r\nUpgrade: TLS/1.3\r\nConnection: Upgrade, close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(REFUSAL)}\r\n\r\n${REFUSAL}`);
    });
  };
}

/// From this machine: over loopback, or to the one address a Host may listen at, from that address.
function isHere(socket: Socket): boolean {
  const [remote, local] = [socket.remoteAddress, socket.localAddress].map(address => address?.replace(/^::ffff:/, ''));
  return remote !== undefined && (remote === '::1' || remote.startsWith('127.') || remote === local);
}
