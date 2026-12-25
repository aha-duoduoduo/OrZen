import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startClaudeLogin } from '../src/agents/claude/login.ts';

// What `claude auth login` 2.1.354 writes (recorded 2026-12-22): signing in again did nothing while
// the Host looked for the address on the same line as "visit:".
test('the sign-in address Claude Code writes is found', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'orzen-claude-login-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const program = join(folder, 'claude');
  await writeFile(program, `#!/bin/sh
"$BROWSER" 'https://claude.ai/oauth/authorize?local'
printf 'Opening browser to sign in…\\n'
printf "If the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?code\\nPaste code here if prompted > "
read code
`, { mode: 0o700 });
  const flow = await startClaudeLogin(program, process.env, null);
  assert.equal(flow.url, 'https://claude.ai/oauth/authorize?code');
  assert.equal(flow.localUrl, 'https://claude.ai/oauth/authorize?local');
  await flow.answer('done');
  await flow.done;
});
