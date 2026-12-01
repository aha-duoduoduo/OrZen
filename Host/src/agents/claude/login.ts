import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentLogin, LoginFlow } from '../../contracts/agents.ts';

const STATUS_TIMEOUT_MS = 15_000;
/// How long the sign-in page's addresses take to come, and how long a sign-in may wait for the user.
const ADDRESS_WAIT_MS = 15_000;
const FLOW_TIMEOUT_MS = 10 * 60_000;

/// The claude.ai sign-in Claude Code keeps on this machine, as `claude auth status` reports it. It
/// ends some 30 days after it was made, however often its access is renewed.
export async function claudeLogin(claudePath: string, environment: NodeJS.ProcessEnv): Promise<AgentLogin> {
  const output = await new Promise<string>(resolve => {
    // Signed out, it says so and exits with 1.
    execFile(claudePath, ['auth', 'status'], { env: environment, timeout: STATUS_TIMEOUT_MS }, (_error, stdout) => resolve(String(stdout)));
  });
  let status: { loggedIn?: boolean; email?: string; loginExpiresAt?: string };
  try {
    status = JSON.parse(output);
  } catch {
    throw new Error('Claude Code 没有说明登录状态');
  }
  return { signedIn: status.loggedIn === true, account: status.email ?? null, expiresAt: status.loginExpiresAt ?? null };
}

/// Signs Claude Code in to claude.ai again with `claude auth login`, which needs no terminal: it
/// takes the code the sign-in page shows on its input. The page it would open goes to a program
/// the Host names, which only writes the address down, so an app opens it where the user is.
export async function startClaudeLogin(claudePath: string, environment: NodeJS.ProcessEnv, account: string | null): Promise<LoginFlow> {
  const folder = await mkdtemp(join(tmpdir(), 'orzen-claude-login-'));
  const opener = join(folder, 'open');
  await writeFile(opener, '#!/bin/sh\nprintf \'%s\' "$1" > "$(dirname "$0")/url"\n', { mode: 0o700 });
  const child = spawn(claudePath, ['auth', 'login', '--claudeai', ...(account ? ['--email', account] : [])], {
    env: { ...environment, BROWSER: opener }, stdio: ['pipe', 'pipe', 'pipe']
  });
  // A process that ended before taking the code says why on close.
  child.stdin.on('error', () => undefined);
  let output = '';
  let said = '';
  let answering: { resolve: () => void; reject: (error: Error) => void } | null = null;
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), FLOW_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      void rm(folder, { recursive: true, force: true });
      if (code === 0) resolve();
      else reject(new Error(lastLine(said) || '登录没有完成'));
    });
  });
  // A wrong code leaves it waiting for another; it says so on its error output.
  child.stderr.on('data', chunk => {
    said += plain(String(chunk));
    if (/Invalid code/.test(said)) {
      said = '';
      answering?.reject(new Error('授权码不完整，请复制页面上的整段'));
      answering = null;
    }
  });
  child.stdout.on('data', chunk => { output += plain(String(chunk)); });
  done.then(() => answering?.resolve(), error => answering?.reject(error)).finally(() => { answering = null; });

  const deadline = Date.now() + ADDRESS_WAIT_MS;
  let url: string | null = null;
  let localUrl: string | null = null;
  while (Date.now() < deadline && !(url && localUrl) && child.exitCode === null) {
    url ??= /visit: (https:\/\/\S+)/.exec(output)?.[1] ?? null;
    localUrl ??= (await readFile(join(folder, 'url'), 'utf8').catch(() => '')).trim() || null;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!url) {
    child.kill();
    throw new Error(lastLine(said) || 'Claude Code 没有给出登录页面');
  }
  return {
    url, localUrl, done,
    answer: code => {
      if (child.exitCode !== null) return done;
      child.stdin.write(`${code.trim()}\n`);
      return new Promise<void>((resolve, reject) => { answering = { resolve, reject }; });
    },
    cancel: () => { child.kill(); }
  };
}

/// Terminal output as text: without colours, and links as their address.
function plain(text: string): string {
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.trim() ?? '';
}
