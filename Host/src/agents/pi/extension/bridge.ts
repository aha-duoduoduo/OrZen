import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PERMISSION_TITLE, QUESTION_TOOL, RELOAD_DESCRIPTION } from './protocol.ts';
import { guardUsage, type UsageApi } from './usage.ts';

type Api = UsageApi & {
  registerMcpServer(name: string, config: Record<string, unknown>): void;
  registerCommand(name: string, command: { description: string; handler(args: string, context: CommandContext): Promise<void> }): void;
  on(event: 'tool_call', handler: (event: { toolName: string; input: unknown }, context: Context) => Promise<unknown>): void;
  on(event: 'before_agent_start', handler: (event: { systemPromptOptions: { contextFiles: { path: string; content: string }[] } }) => void): void;
};

interface CommandContext {
  reload(): Promise<void>;
}

interface Context {
  ui: { confirm(title: string, message: string): Promise<boolean> };
}

/// What reads and asks nothing: Pi's own tools, and those another machine gives a session it borrows.
const UNASKED = new Set(['read', 'grep', 'find', 'ls', QUESTION_TOOL, 'mcp__machine__Read', 'mcp__machine__Glob', 'mcp__machine__Grep']);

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
      ...(timeoutSeconds ? { timeout: Number(timeoutSeconds) } : {})
    });
    if (isTrusted) trusted.push(`mcp__${String(name).replace(/[^A-Za-z0-9_]/g, '_')}__`);
  }
  const rules = process.env.ORZEN_PI_RULES;
  // A session another machine borrows reads no instruction files: the user's own, those for every
  // project, are given back as Pi gives them, where another extension may put a model's own in their place.
  if (rules) {
    pi.on('before_agent_start', event => {
      const files = event.systemPromptOptions.contextFiles;
      if (files.some(file => dirname(file.path) === dirname(rules))) return;
      const content = (() => { try { return readFileSync(rules, 'utf8'); } catch { return ''; } })();
      if (content.trim()) files.unshift({ path: rules, content });
    });
  }
  if (process.env.ORZEN_PI_ASK !== '1') return;
  pi.on('tool_call', async (event, context) => {
    if (UNASKED.has(event.toolName) || trusted.some(prefix => event.toolName.startsWith(prefix))) return undefined;
    const approved = await context.ui.confirm(PERMISSION_TITLE, JSON.stringify({ tool: event.toolName, input: event.input }));
    return approved ? undefined : { block: true, reason: `${event.toolName} was not approved` };
  });
}
