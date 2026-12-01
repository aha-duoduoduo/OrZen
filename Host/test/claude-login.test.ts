import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claudeLogin, startClaudeLogin } from '../src/agents/claude/login.ts';
import { temporaryDirectory } from './helpers.ts';

/// A `claude` that signs in as 2.1.318 does: it has the page opened, prints the address for other
/// devices, and reads `code#state` lines; with FAKE_APPROVED it finishes as when the page opened on
/// this machine is approved.
function fakeClaude(folder: string): string {
  const path = join(folder, 'claude');
  writeFileSync(path, `#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then
  printf '{"loggedIn":true,"email":"me@example.com","loginExpiresAt":"2026-11-17T20:17:48.624Z"}\\n'
  exit 0
fi
"$BROWSER" "http://localhost:5555/callback?state=s"
printf 'Opening browser to sign in\\n'
printf "If the browser didn't open, visit: \\033]8;;https://claude.com/cai/oauth/authorize?state=s\\007https://claude.com/cai/oauth/authorize?state=s\\033]8;;\\007\\n"
printf 'Paste code here if prompted > '
if [ -n "$FAKE_APPROVED" ]; then sleep 0.2; printf 'Login successful.\\n'; exit 0; fi
while read line; do
  case "$line" in
    *#*) ;;
    *) printf 'Invalid code. Please make sure the full code was copied.\\n' >&2; continue ;;
  esac
  if [ "$line" = "good#s" ]; then printf 'Login successful.\\n'; exit 0; fi
  printf 'Login failed: the code was refused\\n' >&2
  exit 1
done
`);
  chmodSync(path, 0o755);
  return path;
}

test('the sign-in Claude Code keeps is read from its status', async () => {
  const folder = temporaryDirectory();
  try {
    assert.deepEqual(await claudeLogin(fakeClaude(folder.path), process.env),
      { signedIn: true, account: 'me@example.com', expiresAt: '2026-11-17T20:17:48.624Z' });
  } finally {
    folder.remove();
  }
});

test('a sign-in takes the code pasted from another device, and says when it is cut short', async () => {
  const folder = temporaryDirectory();
  try {
    const flow = await startClaudeLogin(fakeClaude(folder.path), process.env, 'me@example.com');
    after(() => flow.cancel());
    assert.equal(flow.url, 'https://claude.com/cai/oauth/authorize?state=s', '终端链接只取地址');
    assert.equal(flow.localUrl, 'http://localhost:5555/callback?state=s', '本该打开的页面记下来，不打开');
    await assert.rejects(flow.answer('only-the-code'), /授权码不完整/);
    await flow.answer('good#s');
    await flow.done;

    const refused = await startClaudeLogin(fakeClaude(folder.path), process.env, null);
    after(() => refused.cancel());
    await assert.rejects(refused.answer('other#s'), /the code was refused/);
    await assert.rejects(refused.done, /the code was refused/);
  } finally {
    folder.remove();
  }
});

test('a sign-in approved on this machine finishes with no code', async () => {
  const folder = temporaryDirectory();
  try {
    const flow = await startClaudeLogin(fakeClaude(folder.path), { ...process.env, FAKE_APPROVED: '1' }, null);
    await flow.done;
  } finally {
    folder.remove();
  }
});
