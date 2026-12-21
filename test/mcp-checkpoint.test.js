import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createNodeRouter, FileQueue } from '../src/node-router.js';
import { createMcpAdapter } from '../src/mcp-adapter.js';

test('offline PC reads queue; a payment checkpoint only resumes via supervised PC', async t => {
  const dir = await mkdtemp(resolve('.bridge-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queue = new FileQueue(dir);
  const origin = 'https://example.test';
  const settings = { queue, pcOrigins: [origin] };
  const cloud = createNodeRouter({ ...settings, pullOnly: true });
  const queued = await cloud.route({ url: origin + '/status', pcRequirement: 'local-sign-in' });
  assert.equal(queued.status, 'queued');
  const worker = createNodeRouter({
    ...settings, local: 'pc',
    pc: { ready: () => true, run: () => ({ status: 'action-required', reason: 'human-gate', gate: 'payment' }) },
    supervisedPc: { ready: () => true, run: (_, options) => {
      assert.equal(options.supervised, true);
      return { status: 'ok', value: 'ready' };
    } }
  });
  assert.equal((await worker.pullOnce())[0].reason, 'human-gate');
  assert.equal((await worker.retry(queued.ticket)).gate, 'payment');
  assert.deepEqual(await worker.pullOnce(), []);
  assert.equal((await worker.retry(queued.ticket, { supervised: true })).status, 'ok');
  assert.deepEqual(await queue.list(), []);
  assert.equal(await queue.checkpoint(queued.ticket), null);
});

test('MCP exposes an allowlisted read only and reports queued work without an error', async () => {
  const handle = createMcpAdapter({ origins: ['https://example.test'], route: args => {
    assert.deepEqual(args, { url: 'https://example.test/status', render: true });
    return { status: 'queued', ticket: 'ticket' };
  } });
  const request = url => ({ id: 1, method: 'tools/call', params: { name: 'browser_read', arguments: { url, render: true } } });
  const ok = await handle(request('https://example.test/status'));
  assert.equal(JSON.parse(ok.result.content[0].text).status, 'queued');
  assert.equal((await handle(request('https://other.example.test'))).error.code, -32602);
});
