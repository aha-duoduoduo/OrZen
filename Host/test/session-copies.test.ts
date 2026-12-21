import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { deleteSessionRecord, moveSessionRecord, projectFolder, sessionFile } from '../src/agents/claude/session-files.ts';
import { deleteSession as deletePiSession, moveSession as movePiSession, sessionFolder } from '../src/agents/pi/sessions.ts';
import { temporaryDirectory } from './helpers.ts';

// A session's records copied to another folder keep its id, as when a lent session's folder was
// brought over to the lending machine's own project: deleting or moving the lent one took
// whichever copy came first, the lending machine's own.
test('deleting or moving a Claude Code session with copies in two folders touches only the copy of the folder named', async () => {
  const directory = temporaryDirectory();
  try {
    const home = join(directory.path, 'home');
    const [own, lent, elsewhere] = ['a-own', 'z-lent', 'm-else'].map(name => {
      mkdirSync(join(directory.path, name));
      return realpathSync(join(directory.path, name));
    }) as [string, string, string];
    const id = randomUUID();
    const copy = (cwd: string) => {
      mkdirSync(projectFolder(home, cwd), { recursive: true });
      writeFileSync(join(projectFolder(home, cwd), `${id}.jsonl`), cwd);
      return join(projectFolder(home, cwd), `${id}.jsonl`);
    };
    const ownCopy = copy(own);
    const lentCopy = copy(lent);
    mkdirSync(join(home, 'file-history', id), { recursive: true });

    await assert.rejects(deleteSessionRecord(home, id, elsewhere), /不止一份/);
    await deleteSessionRecord(home, id, lent);
    assert.ok(existsSync(ownCopy) && !existsSync(lentCopy));
    assert.ok(existsSync(join(home, 'file-history', id)), '还有一份在用它');

    copy(lent);
    await moveSessionRecord(home, id, elsewhere, lent);
    assert.ok(existsSync(ownCopy) && !existsSync(lentCopy) && existsSync(join(projectFolder(home, elsewhere), `${id}.jsonl`)));
  } finally {
    directory.remove();
  }
});

test('deleting or moving a Pi session with copies in two folders touches only the copy of the folder named', async () => {
  const directory = temporaryDirectory();
  try {
    const sessions = join(directory.path, 'sessions');
    const [own, lent, elsewhere] = ['a-own', 'z-lent', 'm-else'].map(name => {
      mkdirSync(join(directory.path, name));
      return realpathSync(join(directory.path, name));
    }) as [string, string, string];
    const id = randomUUID();
    const copy = (cwd: string) => {
      mkdirSync(sessionFolder(sessions, cwd), { recursive: true });
      const path = join(sessionFolder(sessions, cwd), `2026-12-19_${id}.jsonl`);
      writeFileSync(path, `${JSON.stringify({ type: 'session', id, cwd })}\n`);
      return path;
    };
    const ownCopy = copy(own);
    const lentCopy = copy(lent);

    await assert.rejects(deletePiSession(sessions, id, elsewhere), /不止一份/);
    await deletePiSession(sessions, id, lent);
    assert.ok(existsSync(ownCopy) && !existsSync(lentCopy));

    copy(lent);
    await movePiSession(sessions, id, elsewhere, lent);
    assert.ok(existsSync(ownCopy) && !existsSync(lentCopy) && existsSync(join(sessionFolder(sessions, elsewhere), `2026-12-19_${id}.jsonl`)));
  } finally {
    directory.remove();
  }
});

/// A folder this machine runs another machine's sessions in.
function lentFolder(root: string): string {
  mkdirSync(join(root, 'remote-workspaces', '@m1', 'f1'), { recursive: true });
  return realpathSync(join(root, 'remote-workspaces', '@m1', 'f1'));
}

// Importing read the record of this machine's own copy, but took its folder and title from the
// first copy Claude Code came to in any folder, one kept for another machine: deleting or moving
// the conversation then took that one.
test('a Claude Code session read here takes its text, title and folder from the one record it found', async () => {
  const directory = temporaryDirectory();
  const home = join(directory.path, 'home');
  // Claude Code's library, run in this process, finds records by the environment of this process.
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    mkdirSync(join(directory.path, 'own'));
    const own = realpathSync(join(directory.path, 'own'));
    const id = randomUUID();
    const write = (cwd: string, title: string) => {
      mkdirSync(projectFolder(home, cwd), { recursive: true });
      const lines = [
        { type: 'user', uuid: randomUUID(), parentUuid: null, sessionId: id, cwd, timestamp: new Date().toISOString(), message: { role: 'user', content: title } },
        { type: 'custom-title', customTitle: title, sessionId: id }
      ];
      writeFileSync(join(projectFolder(home, cwd), `${id}.jsonl`), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    };
    // Several kept for other machines, so that whichever order Claude Code goes through the
    // projects folder in, one of them comes before this machine's own.
    for (let index = 0; index < 8; index++) write(lentFolder(join(directory.path, `m${index}`)), '乙');
    write(own, '甲');
    const claude = new ClaudeDriver({ executablePath: join(directory.path, 'none'), dataDirectory: directory.path, environment: async () => ({ ...process.env, CLAUDE_CONFIG_DIR: home }), log: () => {} });

    const history = await claude.readSession(id);
    assert.equal(history.cwd, own);
    assert.equal(history.title, '甲');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    directory.remove();
  }
});

// The machine lending an agent keeps another machine's sessions; one of its own of the same id,
// copied over, was cleaned up by Claude Code: deleting or moving its own took the other's.
test('deleting or moving this machine\'s own Claude Code session leaves a copy kept for another machine, even the only one', async () => {
  const directory = temporaryDirectory();
  try {
    const home = join(directory.path, 'home');
    mkdirSync(join(directory.path, 'own'));
    const own = realpathSync(join(directory.path, 'own'));
    const lent = lentFolder(directory.path);
    const id = randomUUID();
    mkdirSync(projectFolder(home, lent), { recursive: true });
    const lentCopy = join(projectFolder(home, lent), `${id}.jsonl`);
    writeFileSync(lentCopy, `${JSON.stringify({ type: 'user', cwd: lent })}\n`);

    assert.equal(await sessionFile(home, id), null);
    await deleteSessionRecord(home, id, own);
    await assert.rejects(moveSessionRecord(home, id, own, own));
    assert.ok(existsSync(lentCopy));
  } finally {
    directory.remove();
  }
});

test('deleting or moving this machine\'s own Pi session leaves a copy kept for another machine, even the only one', async () => {
  const directory = temporaryDirectory();
  try {
    const sessions = join(directory.path, 'sessions');
    mkdirSync(join(directory.path, 'own'));
    const own = realpathSync(join(directory.path, 'own'));
    const lent = lentFolder(directory.path);
    const id = randomUUID();
    mkdirSync(sessionFolder(sessions, lent), { recursive: true });
    const lentCopy = join(sessionFolder(sessions, lent), `2026-12-19_${id}.jsonl`);
    writeFileSync(lentCopy, `${JSON.stringify({ type: 'session', id, cwd: lent })}\n`);

    await deletePiSession(sessions, id, own);
    await assert.rejects(movePiSession(sessions, id, own, own));
    assert.ok(existsSync(lentCopy));
  } finally {
    directory.remove();
  }
});

test('a session is not moved into a folder that has a copy of it already', async () => {
  const directory = temporaryDirectory();
  try {
    const home = join(directory.path, 'home');
    const sessions = join(directory.path, 'sessions');
    const [from, to] = ['a-from', 'b-to'].map(name => {
      mkdirSync(join(directory.path, name));
      return realpathSync(join(directory.path, name));
    }) as [string, string];
    const id = randomUUID();
    for (const cwd of [from, to]) {
      mkdirSync(projectFolder(home, cwd), { recursive: true });
      writeFileSync(join(projectFolder(home, cwd), `${id}.jsonl`), `${JSON.stringify({ type: 'user', cwd, text: cwd })}\n`);
      mkdirSync(sessionFolder(sessions, cwd), { recursive: true });
      writeFileSync(join(sessionFolder(sessions, cwd), `2026-12-19_${id}.jsonl`), `${JSON.stringify({ type: 'session', id, cwd })}\n`);
    }
    await assert.rejects(moveSessionRecord(home, id, to, from), /已经有/);
    await assert.rejects(movePiSession(sessions, id, to, from), /已经有/);
    assert.equal(readFileSync(join(projectFolder(home, to), `${id}.jsonl`), 'utf8').includes(to), true);
    assert.ok(existsSync(join(projectFolder(home, from), `${id}.jsonl`)) && existsSync(join(sessionFolder(sessions, from), `2026-12-19_${id}.jsonl`)));
  } finally {
    directory.remove();
  }
});
