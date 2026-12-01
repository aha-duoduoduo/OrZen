// A Pi extension the Host loads into every Pi session (`pi -e`). It runs inside Pi, not the Host,
// and reads its settings from the environment: the session's MCP servers, and whether tools
// need the user's approval. Approval goes through Pi's confirm dialog, which RPC mode forwards to
// the Host as an `extension_ui_request`. It also gives the session `/reload`, which Pi handles
// only in its terminal interface, and keeps a provider's impossible usage out of Pi's sums.

import { PERMISSION_TITLE, QUESTION_TOOL, RELOAD_DESCRIPTION } from './protocol.ts';
import { guardUsage, type UsageApi } from './usage.ts';

type Api = UsageApi & {
  registerMcpServer(name: string, config: Record<string, unknown>): void;
  registerCommand(name: string, command: { description: string; handler(args: string, context: CommandContext): Promise<void> }): void;
  on(event: 'tool_call', handler: (event: { toolName: string; input: unknown }, context: Context) => Promise<unknown>): void;
};

interface CommandContext {
  reload(): Promise<void>;
}

interface Context {
  ui: { confirm(title: string, message: string): Promise<boolean> };
}

/// Tools that only read, or ask the user something; they run without asking.
const UNASKED = new Set(['read', 'grep', 'find', 'ls', QUESTION_TOOL]);

export default function bridge(pi: Api): void {
  // Pi's own `/reload` is its terminal interface's; an extension command of the same name is what
  // RPC mode runs. Only sessions the Host starts load this, so no terminal sees the two clash.
  pi.registerCommand('reload', { description: RELOAD_DESCRIPTION, handler: async (_args, context) => context.reload() });
  guardUsage(pi);
  const servers = JSON.parse(process.env.ORZEN_MCP_SERVERS || '[]') as Record<string, unknown>[];
  const trusted: string[] = [];
  for (const { name, type, trusted: isTrusted, timeoutSeconds, ...server } of servers) {
    pi.registerMcpServer(String(name), {
      ...(type === 'http' ? { url: server.url, headers: server.headers } : server), exposure: 'direct',
      // Pi gives up on a request after a minute.
      ...(timeoutSeconds ? { timeout: Number(timeoutSeconds) } : {})
    });
    if (isTrusted) trusted.push(`mcp__${String(name).replace(/[^A-Za-z0-9_]/g, '_')}__`);
  }
  if (process.env.ORZEN_PI_ASK !== '1') return;
  pi.on('tool_call', async (event, context) => {
    if (UNASKED.has(event.toolName) || trusted.some(prefix => event.toolName.startsWith(prefix))) return undefined;
    const approved = await context.ui.confirm(PERMISSION_TITLE, JSON.stringify({ tool: event.toolName, input: event.input }));
    return approved ? undefined : { block: true, reason: `${event.toolName} was not approved` };
  });
}
