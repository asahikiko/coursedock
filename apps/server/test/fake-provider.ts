import http from 'node:http';

/**
 * A stand-in for a model provider that speaks the three wire APIs the relay
 * supports and answers every request with a canned reply, streaming when
 * asked. It lets the whole stack (harness -> relay -> provider) run without a
 * real key. Start it standalone for a smoke test:
 *   tsx test/fake-provider.ts 3199
 */
export type FakeProviderOptions = { port?: number; reply?: string; seenRequests?: Array<{ path: string; body: any; headers: http.IncomingHttpHeaders }> };

export function startFakeProvider(opts: FakeProviderOptions = {}): Promise<{ port: number; close: () => Promise<void>; requests: NonNullable<FakeProviderOptions['seenRequests']> }> {
  const reply = opts.reply ?? 'Hello from the fake provider.';
  const requests = opts.seenRequests ?? [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* keep {} */ }
      requests.push({ path: req.url ?? '', body, headers: req.headers });
      const auth = req.headers.authorization ?? req.headers['x-api-key'];
      if (!auth || String(auth).includes('d8k_')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'fake provider: missing or unexchanged key' } }));
      }
      const path = req.url ?? '';
      if (path.endsWith('/responses')) return respondResponses(res, body, reply);
      if (path.endsWith('/chat/completions')) return respondChat(res, body, reply);
      if (path.endsWith('/v1/messages')) return respondAnthropic(res, body, reply);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `fake provider: unknown path ${path}` } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, requests, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const sse = (res: http.ServerResponse, event: string | null, data: unknown) => {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
};

function respondResponses(res: http.ServerResponse, body: any, reply: string) {
  const usage = { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 150 };
  const id = 'resp_fake';
  const item = { id: 'msg_fake', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] };
  const response = { id, object: 'response', status: 'completed', model: body.model, output: [item], usage };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(response));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let seq = 0;
  sse(res, 'response.created', { type: 'response.created', sequence_number: seq++, response: { ...response, status: 'in_progress', output: [], usage: null } });
  sse(res, 'response.output_item.added', { type: 'response.output_item.added', sequence_number: seq++, output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
  sse(res, 'response.content_part.added', { type: 'response.content_part.added', sequence_number: seq++, item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  for (const word of reply.split(/(?<= )/)) {
    sse(res, 'response.output_text.delta', { type: 'response.output_text.delta', sequence_number: seq++, item_id: item.id, output_index: 0, content_index: 0, delta: word });
  }
  sse(res, 'response.output_text.done', { type: 'response.output_text.done', sequence_number: seq++, item_id: item.id, output_index: 0, content_index: 0, text: reply });
  sse(res, 'response.content_part.done', { type: 'response.content_part.done', sequence_number: seq++, item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: reply, annotations: [] } });
  sse(res, 'response.output_item.done', { type: 'response.output_item.done', sequence_number: seq++, output_index: 0, item });
  sse(res, 'response.completed', { type: 'response.completed', sequence_number: seq++, response });
  res.end();
}

function respondChat(res: http.ServerResponse, body: any, reply: string) {
  const usage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, prompt_tokens_details: { cached_tokens: 10 } };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'chatcmpl_fake', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, null, { id: 'chatcmpl_fake', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  for (const word of reply.split(/(?<= )/)) sse(res, null, { id: 'chatcmpl_fake', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { content: word }, finish_reason: null }] });
  sse(res, null, { id: 'chatcmpl_fake', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sse(res, null, { id: 'chatcmpl_fake', object: 'chat.completion.chunk', model: body.model, choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

function respondAnthropic(res: http.ServerResponse, body: any, reply: string) {
  const start = { input_tokens: 80, cache_creation_input_tokens: 15, cache_read_input_tokens: 40, output_tokens: 1 };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', usage: { ...start, output_tokens: 28 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: start } });
  sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const word of reply.split(/(?<= )/)) sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } });
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 28 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

if (process.argv[1]?.endsWith('fake-provider.ts')) {
  const port = Number(process.argv[2] ?? 3199);
  void startFakeProvider({ port }).then(({ port: p }) => console.log(`fake provider listening on http://127.0.0.1:${p}`));
}
