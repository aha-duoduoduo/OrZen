import type { AgentSetup } from '../contracts/agents.ts';
import { appSearch, macApp, type AppSearch } from '../contracts/mac-apps.ts';

interface DesktopApp {
  /// The app's file names, as its maker has named it over time, and its bundle id.
  files: string[];
  id: string;
  /// How the CLI OrZen runs is installed and signed in from a terminal, by the maker's own
  /// instructions; no sign-in for one whose adapter cannot tell whether it is signed in.
  install: string;
  signIn: string | null;
}

/// The desktop apps the agents' makers have for the Mac (checked 2026-12-07). Having the app does
/// not give the CLI: people with the app alone found no Harness in OrZen.
const APPS: Record<string, DesktopApp[]> = {
  'claude-code': [{ files: ['Claude.app'], id: 'com.anthropic.claudefordesktop', install: 'curl -fsSL https://claude.ai/install.sh | bash', signIn: 'claude auth login' }],
  // The Codex app became the new ChatGPT app in July 2026, keeping its id.
  codex: [{ files: ['ChatGPT.app', 'Codex.app'], id: 'com.openai.codex', install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', signIn: 'codex login' }],
  // agy signs in the first time it runs.
  antigravity: [
    { files: ['Antigravity.app'], id: 'com.google.antigravity', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', signIn: 'agy' },
    { files: ['Antigravity IDE.app'], id: 'com.google.antigravity-ide', install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', signIn: 'agy' }
  ],
  opencode: [{ files: ['OpenCode.app'], id: 'ai.opencode.desktop', install: 'curl -fsSL https://opencode.ai/v2/install | bash', signIn: null }],
  deepseek: [{ files: ['DeepSeek Harness.app'], id: 'com.deepseek.dsh', install: 'npm install -g @deepseek-ai/dsh', signIn: null }]
};

/// How long an app found or not is taken as so: the apps ask for the agents every 30 seconds while
/// one is not available.
const LOOK_AGAIN_MS = 30_000;
const looked = new Map<string, { at: number; app: Promise<DesktopApp | null> }>();

/// The agent's desktop app on this Mac.
function desktopApp(agent: string, home: string, search: AppSearch, now: number): Promise<DesktopApp | null> {
  const custom = typeof search.spotlight === 'function';
  const key = `${agent} ${home} ${search.folders?.join(':') ?? ''} ${custom ? '' : String(search.spotlight ?? true)}`;
  const known = custom ? null : looked.get(key);
  if (known && now - known.at < LOOK_AGAIN_MS) return known.app;
  const app = findDesktopApp(agent, home, search);
  if (!custom) looked.set(key, { at: now, app });
  return app;
}

async function findDesktopApp(agent: string, home: string, search: AppSearch): Promise<DesktopApp | null> {
  for (const app of APPS[agent] ?? []) {
    if (await macApp(app.files, app.id, home, search)) return app;
  }
  return null;
}

/// Whether the agent's desktop app is on this Mac.
export async function hasDesktopApp(agent: string, home: string, search: AppSearch = appSearch(), now = Date.now()): Promise<boolean> {
  return Boolean(APPS[agent]) && await desktopApp(agent, home, search, now) !== null;
}

/// What is left to do in a terminal for an agent whose desktop app is here: install its CLI, or
/// sign it in. Null when nothing is, or there is no such app.
export async function agentSetup(agent: string, state: { installed: boolean; signedIn: boolean | null }, home: string, search: AppSearch = appSearch()): Promise<AgentSetup | null> {
  if (!APPS[agent] || (state.installed && state.signedIn !== false)) return null;
  const app = await desktopApp(agent, home, search, Date.now());
  if (!app || (state.installed && !app.signIn)) return null;
  return { missing: state.installed ? 'signIn' : 'program', install: app.install, signIn: app.signIn };
}
