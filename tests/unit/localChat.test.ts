// Direct streaming chat client for OpenAI-compatible servers: SSE parsing, history trimming, streaming.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createToolOutputBudget, parseSseData, streamLocalChat, trimHistory } from '../../electron/localChat';

/** Loopback-only fetch: the unit-test guard replaces the global one. */
const loopbackFetch = ((url: string, init: any) =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method, headers: init.headers }, (res) => {
      resolve(new Response(Readable.toWeb(res) as any, { status: res.statusCode }));
    });
    req.on('error', (e: any) => reject(Object.assign(new TypeError('fetch failed'), { cause: e })));
    init.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')));
    req.end(init.body);
  })) as unknown as typeof fetch;

describe('localChat', () => {
  test('parses content, reasoning, usage and ignores junk', () => {
    assert.deepEqual(parseSseData('{"choices":[{"delta":{"content":"Hi"}}]}'), { content: 'Hi' });
    assert.deepEqual(parseSseData('{"choices":[{"delta":{"reasoning_content":"hm"}}]}'), { reasoning: 'hm' });
    assert.deepEqual(parseSseData('{"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7}}')?.usage, {
      inputTokens: 5,
      outputTokens: 7,
    });
    assert.equal(parseSseData('[DONE]'), null);
    assert.equal(parseSseData('not json'), null);
    assert.throws(() => parseSseData('{"error":{"message":"boom"}}'), /boom/);
  });

  test('trims old history but keeps the last message and never starts on an assistant turn', () => {
    const m = (role: 'user' | 'assistant', n: number) => ({ role, content: 'x'.repeat(n) });
    const out = trimHistory([m('user', 50), m('assistant', 50), m('user', 50), m('assistant', 50), m('user', 50)], 120);
    assert.equal(out[out.length - 1].role, 'user');
    assert.equal(out[0].role, 'user');
    assert.ok(out.length < 5);
    assert.equal(trimHistory([m('user', 1000)], 10).length, 1);
  });

  test('streams a reply from a server, with a slow start', async () => {
    let seenAuth = '';
    let seenBody: any;
    const srv = http.createServer((req, res) => {
      seenAuth = String(req.headers.authorization);
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        seenBody = JSON.parse(b);
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n');
          res.end('data: [DONE]\n\n');
        }, 300);
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    let content = '';
    let reasoning = '';
    const result = await streamLocalChat({
      base: `http://127.0.0.1:${port}/v1`,
      key: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      handlers: { onContent: (t) => (content += t), onReasoning: (t) => (reasoning += t) },
      firstByteTimeoutMs: 5000,
      fetchImpl: loopbackFetch,
    });
    srv.close();
    assert.equal(content, 'Hello');
    assert.equal(reasoning, 'think');
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 4 });
    assert.deepEqual(result.toolCalls, []);
    assert.equal(seenAuth, 'Bearer k');
    assert.equal(seenBody.stream, true);
    assert.deepEqual(seenBody.messages, [{ role: 'user', content: 'hi' }]);
    assert.equal(seenBody.temperature, undefined, 'sampling is left to the server');
  });

  test('assembles streamed tool calls and sends the tool list', async () => {
    let seenBody: any;
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        seenBody = JSON.parse(b);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"list_dir","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const result = await streamLocalChat({
      base: `http://127.0.0.1:${port}/v1`,
      key: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      signal: new AbortController().signal,
      handlers: { onContent() {}, onReasoning() {} },
      firstByteTimeoutMs: 5000,
      fetchImpl: loopbackFetch,
    });
    srv.close();
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(result.toolCalls, [
      { id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' },
      { id: 'call_1', name: 'list_dir', arguments: '{}' },
    ]);
    assert.equal(seenBody.tools.length, 1);
  });

  test('reports an unreachable server and an abort clearly', async () => {
    await assert.rejects(
      streamLocalChat({
        base: 'http://127.0.0.1:1/v1',
        key: 'k',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
        handlers: { onContent() {}, onReasoning() {} },
        firstByteTimeoutMs: 2000,
        fetchImpl: loopbackFetch,
      }),
      /not reachable/
    );
  });
  const base = (port: number) => `http://127.0.0.1:${port}/v1`;
  const handlers = { onContent() {}, onReasoning() {} };
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

  test('does not repeat a tool name resent in every chunk', async () => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"a' } }] } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '":1}' } }] } }] }));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const result = await streamLocalChat({
      base: base((srv.address() as { port: number }).port), key: 'k', model: 'm',
      messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal, handlers,
      firstByteTimeoutMs: 5000, fetchImpl: loopbackFetch,
    });
    srv.close();
    assert.equal(result.toolCalls[0].name, 'read_file');
    assert.equal(result.toolCalls[0].arguments, '{"a":1}');
  });

  test('an already-aborted signal rejects without fetching', async () => {
    const ac = new AbortController();
    ac.abort();
    let called = false;
    await assert.rejects(
      streamLocalChat({
        base: 'http://x/v1', key: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }],
        signal: ac.signal, handlers, firstByteTimeoutMs: 1000,
        fetchImpl: (async () => { called = true; return new Response(''); }) as unknown as typeof fetch,
      }),
      /abort/i
    );
    assert.equal(called, false);
  });

  test('re-trims the history on every request and keeps the system message', async () => {
    let seen: any;
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        seen = JSON.parse(b);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    await streamLocalChat({
      base: base((srv.address() as { port: number }).port), key: 'k', model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u'.repeat(100) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c', content: 't'.repeat(100) },
        { role: 'user', content: 'last' },
      ],
      maxChars: 120, signal: new AbortController().signal, handlers, firstByteTimeoutMs: 5000, fetchImpl: loopbackFetch,
    });
    srv.close();
    assert.equal(seen.messages[0].role, 'system');
    assert.equal(seen.messages[seen.messages.length - 1].content, 'last');
    assert.ok(seen.messages.length < 5);
    assert.notEqual(seen.messages[1].role, 'tool');
  });

  test('gives up when the stream goes silent after starting', async () => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ choices: [{ delta: { content: 'a' } }] }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    await assert.rejects(
      streamLocalChat({
        base: base((srv.address() as { port: number }).port), key: 'k', model: 'm',
        messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal, handlers,
        firstByteTimeoutMs: 5000, idleTimeoutMs: 200, fetchImpl: loopbackFetch,
      }),
      /stopped sending data/
    );
    srv.closeAllConnections();
    srv.close();
  });

  test('tool output budget caps each result and the turn total', () => {
    const b = createToolOutputBudget(10, 15);
    assert.equal(b.cap('abc'), 'abc');
    assert.match(b.cap('x'.repeat(50)), /^x{10}\n\[Output truncated/);
    assert.match(b.cap('y'.repeat(50)), /^y{2}\n\[Output truncated/);
    assert.match(b.cap('zzz'), /^\n\[Output truncated/);
  });
  test('trimHistory never leaves an orphan tool result and counts tool_call arguments', () => {
    const call = (id: string, n: number) => ({ id, type: 'function' as const, function: { name: 'x', arguments: 'a'.repeat(n) } });
    const msgs: any[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [call('c1', 10), call('c2', 10)] },
      { role: 'tool', tool_call_id: 'c1', content: 'r'.repeat(30) },
      { role: 'tool', tool_call_id: 'c2', content: 'r'.repeat(30) },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ];
    for (let max = 0; max < 120; max += 5) {
      const out = trimHistory(msgs, max);
      assert.equal(out[out.length - 1].content, 'next');
      assert.ok(out.length === 1 || (out[0].role !== 'tool' && out[0].role !== 'assistant'), `max ${max}`);
      for (const m of out) {
        if (m.role !== 'tool') continue;
        assert.ok(out.some((p) => p.tool_calls?.some((t) => t.id === m.tool_call_id)), `orphan at max ${max}`);
      }
    }
    // tool_call arguments count toward the budget
    assert.equal(trimHistory([{ role: 'user', content: 'a' }, { role: 'assistant', content: '', tool_calls: [call('c', 500)] }, { role: 'user', content: 'b' }], 100).length, 1);
  });
});
