declare module '@earendil-works/pi-coding-agent' {
  interface BashTool {
    description: string;
    parameters: { properties: Record<string, Record<string, unknown>> } & Record<string, unknown>;
    execute(id: string, input: unknown, signal: AbortSignal, onUpdate: unknown, context: unknown): Promise<unknown>;
  }
  export function createBashToolDefinition(cwd: string, options?: { operations?: { exec(command: string, cwd: string, options: never): Promise<unknown> } }): BashTool;
  export function getShellConfig(): { shell: string; args: string[]; commandTransport?: string };
}
