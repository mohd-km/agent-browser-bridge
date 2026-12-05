import assert from 'node:assert/strict';
import test from 'node:test';
import { httpReader, waterfall } from '../src/waterfall.js';

const url = 'https://workshop.example/home';
const stop = () => assert.fail('Unexpected route');
const response = (body, options = {}) => new Response(body, {
  headers: { 'content-type': 'text/html' }, ...options
});

test('direct HTTP text is cheaper than an API or browser', async () => {
  const http = httpReader({ fetcher: async () => response('<body><h1>Schedule &amp; notes</h1><script>hidden;</script></body>') });
  const result = await waterfall({ url }, { http, connector: stop, browser: stop });
  assert.equal(result.value, 'Schedule & notes');
  assert.equal(result.route, 'http');
});

test('structured connector resolves an HTTP JavaScript shell', async () => {
  const http = httpReader({ fetcher: async () => response('<body><div id="app"></div><script src="/app"></script></body>') });
  const result = await waterfall({ url }, { http, connector: async () => ({ status: 'ok', value: { talks: 3 } }), browser: stop });
  assert.deepEqual(result.value, { talks: 3 });
  assert.deepEqual(result.attempts.map(({ status }) => status), ['needs-browser', 'ok']);
});

test('browser runs after HTTP and connector only if rendering is needed', async () => {
  const http = async () => ({ status: 'needs-browser' });
  const connector = async () => { throw new Error('test connector unavailable'); };
  const result = await waterfall({ url }, { http, connector, browser: async () => ({ status: 'ok' }) });
  assert.equal(result.route, 'browser');
  assert.deepEqual(result.attempts.map(({ route }) => route), ['http', 'connector', 'browser']);
});

test('ordinary HTTP failure does not infer a browser requirement', async () => {
  const http = httpReader({ fetcher: async () => response('missing', { status: 404 }) });
  assert.equal((await waterfall({ url }, { http, browser: stop })).status, 'unavailable');
});

test('access-denial responses and human checks stop escalation', async () => {
  const cases = [response('restricted', { status: 403 }), response('slow down', { status: 429 }),
    response('<body>Verify you are human<script src="/app"></script></body>')];
  for (const raw of cases) {
    const http = httpReader({ fetcher: async () => raw });
    const result = await waterfall({ url, requirement: 'render' }, { http, connector: stop, browser: stop });
    assert.equal(result.status, 'action-required');
  }
});

test('explicit interaction and PC policies skip incompatible readers', async () => {
  for (const task of [{ url, requirement: 'interaction' }, { url, pcRequirement: 'local-sign-in' }]) {
    const browser = async input => {
      assert.deepEqual(input, task);
      return { status: 'ok' };
    };
    assert.equal((await waterfall(task, { http: stop, connector: stop, browser })).route, 'browser');
  }
});

test('explicit rendering still prefers the browser after the HTTP access check', async () => {
  const result = await waterfall({ url, requirement: 'render' }, {
    http: async () => ({ status: 'ok', value: 'server view' }),
    browser: async () => ({ status: 'ok', value: 'rendered view' })
  });
  assert.equal(result.value, 'rendered view');
});

test('redirect handling permits same-origin reads and stops at other origins', async () => {
  const calls = [];
  const http = httpReader({ fetcher: async target => {
    calls.push(target);
    if (target.endsWith('/home')) return new Response(null, { status: 302, headers: { location: '/next' } });
    return new Response(null, { status: 302, headers: { location: 'https://other.example/' } });
  } });
  assert.equal((await waterfall({ url }, { http, browser: stop })).reason, 'cross-origin-redirect');
  assert.deepEqual(calls, [url, 'https://workshop.example/next']);
});

test('bounded reader rejects an oversized streamed response', async () => {
  const http = httpReader({ maxBytes: 3, fetcher: async () => response('abcdef') });
  assert.equal((await http({ url })).reason, 'body-too-large');
});

test('validates HTTP URLs and reports an incomplete browser configuration', async () => {
  await assert.rejects(waterfall({ url: 'file:///sample' }, { http: stop }), /HTTP/);
  const credentialed = new URL(url);
  credentialed.username = 'sample';
  credentialed.password = 'example';
  await assert.rejects(waterfall({ url: credentialed }, { http: stop }), /credentials/);
  const result = await waterfall({ url }, { http: async () => ({ status: 'needs-browser' }) });
  assert.equal(result.status, 'needs-browser');
});
