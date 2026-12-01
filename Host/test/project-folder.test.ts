import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostApi } from '../src/contracts/extensions.ts';
import { projectFolder } from '../src/extensions/relay/messaging.ts';
import { temporaryDirectory } from './helpers.ts';

test('taking back a new project\'s folder removes only the empty folders it made, not what came into them since', async () => {
  const directory = temporaryDirectory();
  try {
    const host = { paths: { home: directory.path, chatRoot: join(directory.path, 'chats') } } as unknown as HostApi;
    mkdirSync(join(directory.path, 'work'));
    const project = await projectFolder(host, join(directory.path, 'work', 'new', 'app'));
    assert.ok(existsSync(project.path));
    // Another conversation's project, made in the new folder meanwhile.
    mkdirSync(join(directory.path, 'work', 'new', 'server'));
    writeFileSync(join(directory.path, 'work', 'new', 'server', 'main.ts'), '');
    await project.undo();
    assert.equal(existsSync(project.path), false);
    assert.ok(existsSync(join(directory.path, 'work', 'new', 'server', 'main.ts')), '别人的文件还在');

    const alone = await projectFolder(host, join(directory.path, 'work', 'solo', 'deep'));
    await alone.undo();
    assert.equal(existsSync(join(directory.path, 'work', 'solo')), false, '自己新建的空目录逐级删掉');
    assert.ok(existsSync(join(directory.path, 'work')), '原来就有的不动');
  } finally {
    directory.remove();
  }
});
