// Gives a conversation many more turns, fast, for measuring long conversations: on the stand-in Pi
// (Host/test/fake-pi.ts), every other turn a table answer and the others several tool calls and a
// paragraph, each answer arriving whole. One connection, each turn sent once the last is over.
// With a third argument, the database of a Host that is not running, the conversation's turns are
// copied into it again and again until it has that many: a hundred thousand items take seconds.
// ORZEN_SEED_FOLDED=1 with it makes the conversation a coordinator, and the copies what folds into a
// line: exchanges with another conversation, up to 300 in a row, a third of them of 250 items, rewound turns,
// a schedule's that found nothing new, the user's own between them; the last turn is an exchange with words
// for the user (`alert`), which end its line.
// ORZEN_SEED_IMAGE=<picture file> makes every tenth turn's answer that picture instead (a folder: every
// turn's, the next three files of it each time, by name), and
// ORZEN_SEED_DIAGRAMS=1 the fifth of every ten one of the Mermaid answers of ORZEN_PI_ANSWERS in turn.
//   ORZEN_PORT=… ORZEN_TOKEN=… node scripts/seed-turns.mjs <conversation id> <turns>
//   node scripts/seed-turns.mjs <conversation id> <turns in all> <database>
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(new URL('../Host/package.json', import.meta.url));
const WebSocket = require('ws');
const diagrams = process.env.ORZEN_SEED_DIAGRAMS ? Object.keys(JSON.parse(readFileSync(process.env.ORZEN_PI_ANSWERS, 'utf8'))) : [];
const picture = process.env.ORZEN_SEED_IMAGE;
const gallery = picture && statSync(picture).isDirectory() ? readdirSync(picture).sort() : [];
const [conversationId, turns, database] = [process.argv[2], Number(process.argv[3]), process.argv[4]];
if (!conversationId || !turns) {
  console.error('用法：node scripts/seed-turns.mjs <对话编号> <轮数> [停着的主机的数据库]');
  process.exit(64);
}
const relayed = { kind: 'agent', conversationId: 'made-up' };
const TURN_OF = {
  exchange: { ext: { relay: { kind: 'message' } } }, long: { ext: { relay: { kind: 'message' } } },
  told: { ext: { relay: { kind: 'message' } }, alert: '写给用户的一段测试文字，没有意义。' },
  rewound: { reverted: { at: '2026-12-14T00:00:00.000Z', by: { kind: 'user' } } }, nothing: { ext: { automation: { nothingNew: true, reason: 'scheduled' } } },
};
const FROM = { exchange: relayed, long: relayed, told: relayed, nothing: { kind: 'extension', name: 'automation' } };
if (database) {
  copy(database);
  process.exit(0);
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
    const text = diagrams.length && turn % 10 === 5 ? diagrams[(turn - 5) / 10 % diagrams.length]
      : gallery.length ? `一次说完 回话：${gallery.slice(turn * 3 - 3, turn * 3).map(name => `![${name}](${picture}/${name})`).join(' ')}`
      : picture && turn % 10 === 0 ? `一次说完 回话：![图](${picture})`
      : turn % 12 === 0 ? `长回答 一次说完 第 ${turn} 轮\n\n${'一段比较长的测试消息，没有意义，只用来让每一轮的高度不一样。'.repeat(1 + turn % 5)}`
      : turn % 2 ? `表格回答 一次说完 第 ${turn} 轮`
      : `几个工具 一次说完 回话：第 ${turn} 轮测试回答，一段用来撑开行高的文字，包含若干无意义的测试内容与说明。`;
    await call('message.send', { requestId: `seed-${conversationId}-${turn}`, conversationId, text });
    await new Promise(resolve => setTimeout(resolve, 30));
    await idle();
  }
  socket.close();
});

function copy(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
  const seq = Number(db.prepare(`SELECT value FROM meta WHERE key = 'seq'`).get().value) + 1;
  const turnsHere = db.prepare('SELECT * FROM turns WHERE conversation_id = ? ORDER BY position').all(conversationId);
  const count = turns - turnsHere.length;
  const items = new Map(turnsHere.map(turn => [turn.id, db.prepare('SELECT * FROM items WHERE turn_id = ? ORDER BY position').all(turn.id)]));
  const insert = { turns: null, items: null };
  for (const table of ['turns', 'items']) {
    const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(column => column.name);
    insert[table] = { columns, statement: db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`) };
  }
  const put = (table, row) => insert[table].statement.run(...insert[table].columns.map(column => row[column]));
  let turnPosition = Number(db.prepare('SELECT MAX(position) AS last FROM turns WHERE conversation_id = ?').get(conversationId).last);
  let position = Number(db.prepare('SELECT MAX(position) AS last FROM items WHERE conversation_id = ?').get(conversationId).last);
  const folded = process.env.ORZEN_SEED_FOLDED ? foldedKinds(count) : null;
  if (folded) {
    const { data } = db.prepare('SELECT data FROM conversations WHERE id = ?').get(conversationId);
    const conversation = JSON.parse(data);
    conversation.ext = { ...conversation.ext, relay: { role: '协调', coordinator: true } };
    db.prepare('UPDATE conversations SET data = ?, seq = ? WHERE id = ?').run(JSON.stringify(conversation), seq, conversationId);
  }
  const most = turnsHere.reduce((most, turn) => (items.get(turn.id).length > items.get(most.id).length ? turn : most));
  for (let index = 0; index < count; index++) {
    const kind = folded?.[index], turn = kind === 'long' ? most : turnsHere[index % turnsHere.length];
    const id = crypto.randomUUID();
    put('turns', { ...turn, id, position: ++turnPosition, seq, data: JSON.stringify({ ...JSON.parse(turn.data), id, position: turnPosition, ...TURN_OF[kind] }) });
    let own = items.get(turn.id);
    if (kind === 'long') {
      const steps = own.filter(item => item.kind !== 'user' && item.parent_id === null).slice(0, -1);
      own = [...own.slice(0, -1), ...Array.from({ length: Math.ceil(250 / steps.length) }, () => steps.map(item => ({ ...item, id: crypto.randomUUID() }))).flat(), own.at(-1)];
    }
    const ids = new Map(own.map(item => [item.id, crypto.randomUUID()]));
    for (const item of own) {
      const parent = item.parent_id && (ids.get(item.parent_id) ?? null);
      position += 1;
      const data = { ...JSON.parse(item.data), id: ids.get(item.id), turnId: id, parentId: parent, nativeId: null, position };
      if (item.kind === 'user' && FROM[kind]) data.data = { ...data.data, from: FROM[kind] };
      put('items', { ...item, id: ids.get(item.id), turn_id: id, parent_id: parent, native_id: null, position, seq, data: JSON.stringify(data) });
    }
  }
  db.prepare('DELETE FROM sections WHERE conversation_id = ?').run(conversationId);
  db.prepare(`UPDATE meta SET value = ? WHERE key = 'seq'`).run(String(seq));
  db.exec('COMMIT');
  db.close();
}

function foldedKinds(count) {
  const some = (kind, times) => Array.from({ length: times }, () => kind), user = some('user', 4);
  const round = [...some('nothing', 40), ...user, ...some('rewound', 60), ...user, ...some('exchange', 10), 'long', ...some('exchange', 10), ...user,
    ...some('exchange', 300).map((kind, index) => (index % 3 === 1 ? 'long' : kind)), ...user, ...some('exchange', 30), ...user, ...some('exchange', 4), 'told'];
  return Array.from({ length: count }, (_, index) => round.at(-1 - (count - 1 - index) % round.length));
}
