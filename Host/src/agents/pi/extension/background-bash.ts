// A Pi extension the Host loads into every Pi session (`pi -e`). Pi's bash tool waits for a command
// however long it takes, with no timeout unless the model asks for one, so one that hangs holds
// the session forever. This replaces how the tool runs a command, keeping everything else of Pi's
// tool: see `background-commands.ts`. It runs inside Pi, not the Host.

import { createBashToolDefinition, getShellConfig } from '@earendil-works/pi-coding-agent';
import { alreadyRunningNote, BackgroundCommands, MISTAKEN_TIMEOUT, movedNote, type BackgroundCommand } from './background-commands.ts';
import { NoteQueue } from './notes.ts';
import { BACKGROUND_MESSAGE, BACKGROUND_STATUS } from './protocol.ts';

interface Api {
  registerTool(tool: Record<string, unknown>): void;
  sendMessage(message: Record<string, unknown>, options: { triggerTurn: boolean; deliverAs: 'followUp' }): Promise<void> | void;
  on(event: 'session_shutdown' | 'agent_start' | 'agent_settled', handler: () => void): void;
  on(event: 'tool_result', handler: (event: ToolResult) => ToolResult | undefined): void;
  on(event: 'input', handler: (event: { streamingBehavior?: 'steer' | 'followUp' }) => undefined): void;
}

interface Context {
  ui: { setStatus(key: string, text: string | undefined): void; notify(message: string, type: 'info'): void };
  cwd?: string;
}

interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: unknown;
  details?: unknown;
  isError?: boolean;
  /// Set when another tool, not the model, made the call.
  parentToolCallId?: string;
}

interface ToolContent {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  [key: string]: unknown;
}

export default function backgroundBash(pi: Api): void {
  let context: Context | null = null;
  const limits = JSON.parse(process.env.ORZEN_PI_BASH_LIMITS || '{}');
  const notes = new NoteQueue({
    gatherMs: limits.gatherMs,
    show: summary => context?.ui.notify(summary, 'info'),
    send: (content, summary) => {
      // A failed wake-up leaves the command's end unreported, but the session goes on.
      void Promise.resolve(pi.sendMessage(
        { customType: BACKGROUND_MESSAGE, content, display: true, details: { summary } }, { triggerTurn: true, deliverAs: 'followUp' }
      )).catch(() => undefined);
    }
  });
  const commands = new BackgroundCommands({
    limits, notify: note => notes.add(note),
    count: running => context?.ui.setStatus(BACKGROUND_STATUS, running ? String(running) : undefined)
  });
  pi.on('agent_start', () => notes.running(true));
  pi.on('agent_settled', () => notes.running(false));
  // What came in while the agent works reaches it with its next result, not as a message of its own.
  pi.on('tool_result', event => {
    if (event.parentToolCallId) return undefined;
    const text = notes.forTool();
    if (!text) return undefined;
    return { ...event, content: [...event.content, { type: 'text', text }] };
  });
  // A message that joins the run would wait for a command running in the foreground to end: the
  // command goes on in the background, and the agent takes the message at once.
  pi.on('input', event => {
    if (event.streamingBehavior === 'steer') commands.moveForMessage();
    return undefined;
  });
  pi.on('session_shutdown', () => {
    notes.close();
    commands.close();
  });
  const describe = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...describe,
    description: `${describe.description} A command still running after ${commands.moveAfterSeconds} seconds moves to the background and keeps running: the call returns, and you are told when it ends. A command starting with sleep is stopped instead. A timeout, in seconds, stops the command when it passes, in the background too.`,
    parameters: {
      ...describe.parameters,
      properties: {
        ...describe.parameters.properties,
        timeout: { ...describe.parameters.properties.timeout, description: `Seconds after which the command is stopped (optional, below ${MISTAKEN_TIMEOUT}). Without one it runs until it ends.` }
      }
    },
    async execute(id: string, input: { command: string; timeout?: number }, signal: AbortSignal, onUpdate: unknown, ctx: Context) {
      context = ctx;
      const cwd = ctx.cwd ?? process.cwd();
      const running = commands.running(input.command, cwd);
      if (running) return { content: [{ type: 'text', text: alreadyRunningNote(running) }], details: undefined, isError: true };
      let moved: BackgroundCommand | undefined;
      const tool = createBashToolDefinition(cwd, {
        operations: {
          exec: async (command: string, directory: string, options: Parameters<BackgroundCommands['run']>[3]) => {
            const result = await commands.run(getShellConfig(), command, directory, options);
            moved = result.moved;
            return result;
          }
        }
      });
      const result = await tool.execute(id, input, signal, onUpdate, ctx) as ToolContent;
      if (!moved) return result;
      const ignored = input.timeout !== undefined && input.timeout >= MISTAKEN_TIMEOUT ? input.timeout : null;
      const note = movedNote(moved, commands.moveAfterSeconds, ignored);
      const text = result.content[0]?.text;
      return {
        ...result,
        content: [{ type: 'text', text: text && text !== '(no output)' ? `${text}\n\n${note}` : note }],
        ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, exit_code: -1 } } : {})
      };
    }
  });
}
