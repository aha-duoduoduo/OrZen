import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginEnvironment } from '../src/agents/login-environment.ts';

type Reply = { text: string } | { command: string };

/// Environments for the checks: DeepSeek in a folder of its own, with this machine's key through
/// links, so it is not read here; OpenCode in one of its own too, asking a stand-in model served
/// here (`standin/echo`) that answers with what `reply` makes of a request.
export async function separateHomes(reply: (body: string) => Reply) {
  const scratch = mkdtempSync(join(tmpdir(), 'orzen-homes-'));
  const dshHome = join(scratch, 'dsh');
  mkdirSync(join(dshHome, 'profiles'), { recursive: true });
  for (const name of ['.env', 'cordis.patch.yml']) symlinkSync(join(homedir(), '.dsh', name), join(dshHome, name));
  cpSync(join(homedir(), '.dsh', 'profiles', 'acp'), join(dshHome, 'profiles', 'acp'), { recursive: true });
  const model = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => {
      const said = reply(body);
      const part = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const [delta, finish] = 'text' in said ? [{ content: said.text }, 'stop']
        : [{ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: said.command, description: 'test', timeout: 120_000 }) } }] }, 'tool_calls'];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`${part({ role: 'assistant', ...delta }, null)}${part({}, finish as string)}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  mkdirSync(join(scratch, 'opencode', 'config', 'opencode'), { recursive: true });
  writeFileSync(join(scratch, 'opencode', 'config', 'opencode', 'opencode.json'), JSON.stringify({
    provider: { standin: { npm: '@ai-sdk/openai-compatible', name: 'Stand-in', options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'none' }, models: { echo: { name: 'Echo', tool_call: true } } } }
  }));
  const base = loginEnvironment();
  const environments: Record<string, () => Promise<NodeJS.ProcessEnv>> = {
    antigravity: base,
    deepseek: async () => ({ ...(await base()), DSH_HOME: dshHome }),
    opencode: async () => ({ ...(await base()), ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map(kind => [`XDG_${kind}_HOME`, join(scratch, 'opencode', kind.toLowerCase())])) })
  };
  const close = () => {
    model.close();
    rmSync(scratch, { recursive: true, force: true });
  };
  return { environments, dshHome, close };
}
