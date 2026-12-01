// node --test Plugins/translate/translate.test.ts
// A local server stands in for an OpenAI-compatible service: both formats, the thinking asked for,
// the copy kept, and a failure said in words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import plugin from './index.ts';

function fakeHost(settings: Record<string, unknown>) {
  const methods = new Map<string, (params: Record<string, unknown>) => unknown>();
  const state = new Map<string, unknown>();
  const host = {
    method: (name: string, handler: (params: Record<string, unknown>) => unknown) => methods.set(name, handler),
    settings: () => settings,
    state: { get: (key: string, owner = '') => (state.get(owner + '|' + key) ?? null) as any, set: (key: string, value: unknown, owner = '') => { state.set(owner + '|' + key, value); } },
    log: () => {}
  };
  plugin.setup(host);
  return { call: (params: Record<string, unknown>) => methods.get('text')!(params) as Promise<{ text: string }>,
    callBatch: (params: Record<string, unknown>) => methods.get('batch')!(params) as Promise<{ texts: string[] }>, state };
}

test('translates by either format and keeps what it translated', async () => {
  const seen: { url: string; body: any; auth?: string }[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ url: request.url ?? '', body, auth: request.headers.authorization });
      response.setHeader('content-type', 'application/json');
      if (request.url === '/v1/responses') {
        response.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }] }));
      } else if (body.messages?.[1]?.content === 'One\n\n%%\n\nTwo') {
        response.end(JSON.stringify({ choices: [{ message: { content: '一\n%%\n二' } }] }));
      } else if (body.messages?.[1]?.content === 'Bad\n\n%%\n\nPair') {
        response.end(JSON.stringify({ choices: [{ message: { content: '只有一段' } }] }));
      } else if (body.messages?.[1]?.content === 'boom') {
        response.statusCode = 401;
        response.end('{"error":"bad key"}');
      } else {
        response.end(JSON.stringify({ choices: [{ message: { content: ' 你好，世界 ' } }] }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  try {
    const chat = fakeHost({ format: 'chat', baseUrl: base, apiKey: 'k', model: 'm' });
    assert.deepEqual(await chat.call({ text: 'Hello, world', conversationId: 'c1' }), { text: '你好，世界' });
    assert.equal(seen[0].url, '/v1/chat/completions');
    assert.equal(seen[0].auth, 'Bearer k');
    assert.equal(seen[0].body.messages[1].content, 'Hello, world');
    assert.equal(seen[0].body.reasoning_effort, 'none', 'no thinking unless set');
    // The same words again: the copy kept, no second request.
    assert.deepEqual(await chat.call({ text: 'Hello, world', conversationId: 'c1' }), { text: '你好，世界' });
    assert.equal(seen.length, 1);
    await assert.rejects(chat.call({ text: 'boom' }), (error: any) => error.code === 'invalid' && error.message.includes('401'));

    const responses = fakeHost({ format: 'responses', baseUrl: base, apiKey: 'k', model: 'm' });
    assert.deepEqual(await responses.call({ text: 'Hi' }), { text: '你好' });
    assert.equal(seen.at(-1)!.url, '/v1/responses');
    assert.equal(seen.at(-1)!.body.input, 'Hi');
    assert.deepEqual(seen.at(-1)!.body.reasoning, { effort: 'none' });
    const low = fakeHost({ format: 'responses', baseUrl: base, apiKey: 'k', model: 'm', effort: 'low' });
    await low.call({ text: 'Hi' });
    assert.deepEqual(seen.at(-1)!.body.reasoning, { effort: 'low' });
    // Not said at all, for a service that does not know the field.
    const unsaid = fakeHost({ format: 'chat', baseUrl: base, apiKey: 'k', model: 'm', effort: 'auto' });
    await unsaid.call({ text: 'Hello, world' });
    assert.equal('reasoning_effort' in seen.at(-1)!.body, false);

    // Paragraphs in one request, split back by their separator; a reply with another number of
    // paragraphs is put right one by one.
    const batched = fakeHost({ format: 'chat', baseUrl: base, apiKey: 'k', model: 'm' });
    const before = seen.length;
    const batch = (params: Record<string, unknown>) => (batched as any).callBatch(params);
    assert.deepEqual(await batch({ texts: ['One', 'Two'] }), { texts: ['一', '二'] });
    assert.equal(seen.length, before + 1);
    assert.match(seen.at(-1)!.body.messages[1].content, /One\n\n%%\n\nTwo/);
    assert.deepEqual(await batch({ texts: ['One', 'Two'] }), { texts: ['一', '二'] });
    assert.equal(seen.length, before + 1, 'kept, not asked again');
    assert.deepEqual(await batch({ texts: ['Bad', 'Pair'] }), { texts: ['你好，世界', '你好，世界'] });

    const unset = fakeHost({ format: 'chat', baseUrl: '', model: '' });
    await assert.rejects(unset.call({ text: 'Hi' }), (error: any) => error.code === 'unsupported');
  } finally {
    server.close();
  }
});
