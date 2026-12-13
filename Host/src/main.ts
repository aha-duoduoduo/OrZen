import type { ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpDriver } from './agents/acp/driver.ts';
import { antigravityAgent, antigravityFlavor } from './agents/acp/antigravity.ts';
import { openCodeAgent, openCodeFlavor } from './agents/acp/opencode.ts';
import { deepSeekAgent, deepSeekFlavor } from './agents/acp/deepseek.ts';
import type { AcpAgentConfig } from './agents/acp/session.ts';
import type { AcpFlavor } from './agents/acp/flavor.ts';
import { lateAgent } from './agents/late.ts';
import { ClaudeDriver } from './agents/claude/driver.ts';
import { CodexDriver } from './agents/codex/driver.ts';
import { RemoteDriver } from './agents/remote/driver.ts';
import { ClaudeChoice, THIS_MACHINE } from './agents/remote/claude-choice.ts';
import { PiDriver } from './agents/pi/driver.ts';
import { AgentProcesses } from './agents/processes.ts';
import { loginEnvironment } from './agents/login-environment.ts';
import { startHost } from './app.ts';
import { packageVersion } from './server/version.ts';
import { loadConfig } from './config.ts';
import { discover } from './core/loader.ts';
import { MacApp } from './core/mac-app.ts';
import { log } from './log.ts';
import { LauncherLink } from './server/updates.ts';
import { markLauncherModule } from '../launcher/launcher.ts';
import { traceWriter } from './traces.ts';
import { errorText } from './contracts/errors.ts';

const config = loadConfig();
const environment = loginEnvironment();
const traces = config.trace ? traceWriter(join(config.dataDirectory, 'traces')) : null;
const trace = (agent: string) => (traces ? { trace: traces(agent) } : {});
// What each agent runs in, noted for the next Host in case this one is killed.
const processes = new AgentProcesses(join(config.dataDirectory, 'agent-processes'), log);
const noted = (agent: string) => ({ onProcess: (child: ChildProcess) => processes.track(agent, child) });
const local = new ClaudeDriver({ executablePath: config.claudePath, dataDirectory: config.dataDirectory, environment, log, ...trace('claude-code'), ...noted('claude-code') });
// Until one is chosen: this machine's own when it is signed in, else the one its install named.
const automatic = config.claudeMachine && !(await local.signedIn().catch(() => false)) ? config.claudeMachine : THIS_MACHINE;
const claude = new ClaudeChoice(local, new RemoteDriver({ runner: automatic, environment, log }), automatic);
const acp = (agent: AcpAgentConfig) => new AcpDriver(agent, { environment, hostVersion: packageVersion(), dataDirectory: config.dataDirectory, log, ...trace(agent.id), ...noted(agent.id) });
// Antigravity, OpenCode and DeepSeek Harness are run once their CLI is found on this machine,
// which is looked for again while it is not, so one installed later shows up without a restart.
const late = (id: string, name: string, find: () => Promise<AcpAgentConfig | null>) =>
  lateAgent(id, name, async () => { const found = await find(); return found && acp(found); });
const BUILT_IN_FLAVORS: Record<string, AcpFlavor | undefined> = { antigravity: antigravityFlavor, opencode: openCodeFlavor, deepseek: deepSeekFlavor };
const agents = [
  claude,
  new CodexDriver({ executablePath: config.codexPath, environment, hostVersion: packageVersion(), log, ...trace('codex'), ...noted('codex') }),
  new PiDriver({ executablePath: config.piPath, environment, log, ...trace('pi'), ...noted('pi') }),
  // One configured by the same id (a stand-in, in tests and the demo) takes a built-in one's
  // place, and speaks the protocol its way.
  ...[
    late('antigravity', 'Antigravity', () => antigravityAgent(environment, { dataDirectory: config.dataDirectory, log })),
    late('opencode', 'OpenCode', () => openCodeAgent(environment)),
    late('deepseek', 'DeepSeek', () => deepSeekAgent(environment))
  ].filter(agent => !config.acpAgents.some(configured => configured.id === agent.id)),
  ...config.acpAgents.map(agent => acp({ ...agent, flavor: BUILT_IN_FLAVORS[agent.id] }))
].filter(agent => config.onlyAgents.length === 0 || config.onlyAgents.includes(agent.id));
const launcher = LauncherLink.fromProcess();
// A runtime installed before the launcher had its package.json gets it, or the launcher may not
// load at its next start (launcher.ts).
if (launcher) await markLauncherModule(dirname(launcher.statePath)).catch(error => log('launcher.mark.failed', { error: errorText(error) }));
const host = await startHost({
  config,
  log,
  launcher,
  app: launcher && MacApp.carrying(),
  // The built-in extensions are found like any others; each can be turned off or replaced.
  extensions: await discover(fileURLToPath(new URL('./extensions', import.meta.url)), 'built-in'),
  agents,
  processes,
  // This machine runs its Claude Code for others, and may use another machine's.
  remote: agents.includes(claude) ? { runs: local, uses: claude } : null
});

let stopping = false;
async function stop(reason: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('host.stopping', { reason });
  await host.close().catch(error => log('host.close.failed', { error: String(error) }));
  process.exit(exitCode);
}

process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('uncaughtException', error => {
  log('host.uncaught.error', { error: error.message, stack: error.stack });
  void stop('uncaughtException', 1);
});
// A promise nobody waited on failed: the work it belonged to is lost, but the Host's state is not,
// so the Host keeps running for everything else.
process.on('unhandledRejection', error => {
  log('host.unhandled.error', { error: errorText(error), stack: error instanceof Error ? error.stack : undefined });
});

// The launcher stops the Host with SIGTERM; a launcher that is gone takes the Host with it.
launcher?.onClose(() => void stop('launcher exited'));

// When an app runs the Host as its child, the Host ends with it.
if (config.parentPid) {
  const parent = config.parentPid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      void stop('parent exited');
    }
  }, 2_000).unref();
}

// How long the Host could answer no one, busy or starved of the processor: what tells a busy
// machine from a network when the apps lose it.
let beat = performance.now();
setInterval(() => {
  const now = performance.now();
  const stalledMs = Math.round(now - beat - 1_000);
  if (stalledMs >= 2_000) log('host.stalled', { stalledMs });
  beat = now;
}, 1_000).unref();

log('host.listening', {
  address: config.bindAddress,
  port: host.port,
  host: host.info,
  dataDirectory: config.dataDirectory,
  authenticated: Boolean(config.token),
  extensions: host.extensions.loaded
});
