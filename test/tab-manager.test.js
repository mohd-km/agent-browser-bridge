import assert from 'node:assert/strict';
import test from 'node:test';
import { TabManager } from '../src/tab-manager.js';

function setup() {
  let now = 0;
  let nextTarget = 0;
  const open = new Set(['user']);
  const adapter = {
    async openBackground() { const target = ++nextTarget; open.add(target); return target; },
    async close(target) { open.delete(target); }
  };
  return { manager: new TabManager({ adapter, now: () => now, leaseMs: 100 }),
    advance: elapsed => { now += elapsed; }, adapter, open };
}

test('agents receive distinct owned tabs and cannot access each other', async () => {
  const { manager, open } = setup();
  const [a, b] = await Promise.all([manager.acquire('a'), manager.acquire('b')]);
  assert.notEqual(await manager.use(a, 'a', x => x), await manager.use(b, 'b', x => x));
  await assert.rejects(manager.use(a, 'b', () => assert.fail()), /another agent/);
  await assert.rejects(manager.release(a, 'b'), /another agent/);
  await manager.release(a, 'a');
  await manager.release(b, 'b');
  assert.deepEqual([...open], ['user']);
});

test('busy tab cannot be reused or closed during an in-flight operation', async () => {
  const { manager, advance, open } = setup();
  const id = await manager.acquire('a');
  const { resolve, promise } = Promise.withResolvers();
  const working = manager.use(id, 'a', () => promise);
  advance(101);
  await assert.rejects(manager.use(id, 'a', () => assert.fail()), /busy or expired/);
  assert.equal(await manager.release(id, 'a'), false);
  assert.deepEqual(await manager.cleanup(), { closed: 0, failed: 0 });
  resolve();
  await working;
  assert.deepEqual(await manager.cleanup(), { closed: 1, failed: 0 });
  assert.deepEqual([...open], ['user']);
});

test('renewal extends the current lease and an expired lease cannot be renewed', async () => {
  const { manager, advance } = setup();
  const id = await manager.acquire('a');
  advance(30);
  assert.equal(manager.renew(id, 'a'), 130);
  advance(100);
  assert.throws(() => manager.renew(id, 'a'), /expired/);
  assert.deepEqual(await manager.cleanup(), { closed: 1, failed: 0 });
});

test('cleanup retries a failed close and never retries a closed lease', async () => {
  const { manager, advance, adapter } = setup();
  const close = adapter.close;
  adapter.close = async () => { throw new Error('busy adapter'); };
  await manager.acquire('a');
  advance(101);
  assert.deepEqual(await manager.cleanup(), { closed: 0, failed: 1 });
  adapter.close = close;
  assert.deepEqual(await manager.cleanup(), { closed: 1, failed: 0 });
  assert.deepEqual(await manager.cleanup(), { closed: 0, failed: 0 });
});
