#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// A `claude` that is installed but not signed in, as Claude Code 2.1.318 is (2026-12-04): its
// status says so, and a message gets the error as a "successful" answer, as recorded from it.
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('2.1.318 (Claude Code)\n');
} else if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(`${JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', loginExpiresAt: null }, null, 2)}\n`);
  process.exitCode = 1;
} else {
  const say = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const session = '00000000-0000-4000-8000-000000000000';
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const response = message.request?.subtype === 'initialize'
        ? { commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [{ value: 'default', displayName: 'Default', description: '' }], account: {} }
        : {};
      say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    } else if (message.type === 'user') {
      say({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), tools: [], mcp_servers: [], model: 'claude-opus-5-5', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], uuid: session });
      say({
        type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'api_error',
        duration_ms: 1, duration_api_ms: 0, num_turns: 1, stop_reason: 'stop_sequence', session_id: session, total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: session
      });
    }
  }
}
