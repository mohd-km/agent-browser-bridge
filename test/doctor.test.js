import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { doctor, loopbackEndpoint, probeCdp, processStatus } from '../src/doctor.js';

async function server(t, handler) {
  const listener = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => listener.close());
  await once(listener, 'listening');
  return listener.address().port;
}

test('checks real CDP discovery and Playwright TCP listeners', async t => {
  const port = await server(t, (_, response) => response.end(JSON.stringify({
    Browser: 'Chrome', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/demo'
  })));
  const cdp = 'http://127.0.0.1:' + port;
  assert.equal(await probeCdp(cdp), 'ws://127.0.0.1:' + port + '/devtools/browser/demo');
  assert.deepEqual(await doctor({ cdp, playwrightPort: port }), {
    ok: true, checks: [{ check: 'cdp', status: 'ready' }, { check: 'playwright-tcp', status: 'ready' }], actions: []
  });
});

test('reports invalid discovery and verifies a supervised recovery', async t => {
  let available = false;
  const port = await server(t, (_, response) => response.end(JSON.stringify({
    Browser: 'Chrome', webSocketDebuggerUrl: available ? 'ws://127.0.0.1/devtools/browser/demo' : 'ws://other.example/devtools/browser/demo'
  })));
  const cdp = 'http://127.0.0.1:' + port;
  const before = await doctor({ cdp });
  assert.equal(before.ok, false);
  assert.equal(before.actions[0].status, 'recommended');
  const after = await doctor({ cdp, repair: true, restartCdp: async () => { available = true; } });
  assert.equal(after.ok, true);
  assert.equal(after.actions[0].status, 'applied');
});

test('rejects non-loopback, credentialed and path-bearing debug endpoints', () => {
  for (const url of ['http://other.example', 'http://a:test@127.0.0.1', 'http://127.0.0.1/other']) {
    assert.throws(() => loopbackEndpoint(url), /loopback/);
  }
  assert.equal(loopbackEndpoint('http://[::1]:9222'), 'http://[::1]:9222');
});

test('repairs only stale bridge locks and asks the parent to reap zombie children', async t => {
  const path = await mkdtemp(join(process.cwd(), '.test-locks-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const name = (number) => 'browser-00000000-0000-0000-0000-00000000000' + number + '.lock';
  for (const pid of [2, 3, 4]) {
    await writeFile(join(path, name(pid)), JSON.stringify({ format: 'bridge-browser-lock-v1', pid }));
  }
  await writeFile(join(path, 'unrelated.lock'), '');
  if (process.platform !== 'win32') await symlink('unrelated.lock', join(path, name(5)));
  const inspectProcess = async pid => ({ 2: 'running', 3: 'missing', 4: 'zombie' })[pid];
  const before = await doctor({ lockDirectory: path, inspectProcess });
  assert.equal(before.actions.filter(action => action.action === 'remove-stale-lock').length, 2);
  const after = await doctor({ lockDirectory: path, repair: true, inspectProcess });
  assert.equal(after.actions.filter(action => action.status === 'applied').length, 2);
  assert.equal(after.actions.find(action => action.action === 'reap-managed-browser-via-parent').status, 'recommended');
  const names = await readdir(path);
  assert.ok(names.includes(name(2)));
  assert.ok(!names.includes(name(3)));
  assert.ok(!names.includes(name(4)));
  assert.ok(names.includes('unrelated.lock'));
  assert.equal(await processStatus(process.pid), 'running');
});
