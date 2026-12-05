import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createNodeRouter, FileQueue } from '../src/node-router.js';

const url = 'https://workshop.example/page';
const pcOrigins = [new URL(url).origin];
const ready = run => ({ ready: async () => true, run });
const offline = { ready: async () => false, run: () => assert.fail() };

async function fileQueue(t) {
  const path = await mkdtemp(join(process.cwd(), '.test-queue-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return new FileQueue(path);
}

test('prefers headless cloud by default', async () => {
  const cloud = ready(async (_, mode) => ({ status: 'ok', value: mode.headless }));
  const router = createNodeRouter({ cloud, pc: ready(assert.fail), pcOrigins });
  assert.deepEqual(await router.route({ url }), { status: 'ok', value: true, node: 'cloud' });
});

test('trusted cloud adapter can request approved local sign-in', async () => {
  const cloud = ready(async () => ({ status: 'pc-required', reason: 'local-sign-in' }));
  const pc = ready(async (task, mode) => {
    assert.equal(task.pcRequirement, 'local-sign-in');
    return { status: 'ok', value: mode.headless };
  });
  const router = createNodeRouter({ cloud, pc, pcOrigins });
  assert.deepEqual(await router.route({ url }), { status: 'ok', value: false, node: 'pc' });
  assert.equal((await router.route({ url: 'https://other.example/' })).reason, 'pc-route-not-approved');
});

test('an explicit approved local-network request never makes a cloud request', async () => {
  const router = createNodeRouter({ cloud: ready(assert.fail), pc: ready(async () => ({ status: 'ok' })), pcOrigins });
  assert.equal((await router.route({ url, pcRequirement: 'approved-local-network' })).node, 'pc');
});

test('PC-first falls back to cloud only for compatible work', async () => {
  const cloud = ready(async () => ({ status: 'ok' }));
  const router = createNodeRouter({ cloud, pc: offline, local: 'pc', pcOrigins });
  assert.equal((await router.route({ url })).node, 'cloud');
  assert.equal((await router.route({ url, requirement: 'interaction' })).reason, 'node-offline');
});

test('a standalone PC renders ordinary pages, while special routing needs an approved origin', async () => {
  const pc = ready(async task => {
    assert.equal(task.pcRequirement, undefined);
    return { status: 'ok' };
  });
  const router = createNodeRouter({ local: 'pc', pc });
  assert.equal((await router.route({ url })).node, 'pc');
  assert.equal((await router.route({ url, pcRequirement: 'local-sign-in' })).reason, 'pc-route-not-approved');
  assert.throws(() => createNodeRouter({ pcOrigins: [url] }), /exact PC origin/);
});

test('access challenges remain action-required and are never retried on PC', async () => {
  const cloud = ready(async () => ({ status: 'action-required', reason: 'access-restricted' }));
  const router = createNodeRouter({ cloud, pc: ready(assert.fail), pcOrigins });
  assert.equal((await router.route({ url })).reason, 'access-restricted');
});

test('offline PC tickets deduplicate across concurrent requests and survive reopening', async t => {
  const queue = await fileQueue(t);
  const request = { url, pcRequirement: 'local-sign-in' };
  const router = createNodeRouter({ pc: offline, queue, pcOrigins });
  const results = await Promise.all(Array.from({ length: 5 }, () => router.route(request)));
  assert.equal(results[0].status, 'queued');
  assert.ok(results.every(result => result.ticket === results[0].ticket));
  const reopened = new FileQueue(queue.directory);
  assert.deepEqual(await reopened.list(), [results[0].ticket]);
  const recovered = createNodeRouter({ pc: ready(async task => {
    assert.equal(task.requirement, 'render');
    return { status: 'ok' };
  }), queue: reopened, pcOrigins });
  assert.equal((await recovered.retry(results[0].ticket)).node, 'pc');
  assert.deepEqual(await reopened.list(), []);
});

test('offline queue keeps failed reads pending and rejects interaction or parameterized requests', async t => {
  const queue = await fileQueue(t);
  const pc = offline;
  const router = createNodeRouter({ pc, queue, pcOrigins });
  const request = { url, pcRequirement: 'local-sign-in' };
  const { ticket } = await router.route(request);
  assert.equal((await router.retry(ticket)).ticket, ticket);
  assert.equal((await router.route({ ...request, url: url + '?credential=sample' })).status, 'unavailable');
  assert.equal((await router.route({ ...request, requirement: 'interaction' })).status, 'unavailable');
  await assert.rejects(router.retry('../bad-path'), /Invalid ticket/);
  assert.deepEqual(await queue.list(), [ticket]);
});

test('shared pull routes only locally and emits status without browser content', async t => {
  const queue = await fileQueue(t);
  const publisher = createNodeRouter({ pc: ready(assert.fail), pcOrigins, queue, pullOnly: true });
  const request = { url, pcRequirement: 'local-sign-in' };
  const { ticket, status } = await publisher.route(request);
  assert.equal(status, 'queued');
  assert.equal((await publisher.retry(ticket)).reason, 'retry-on-pc');
  await assert.rejects(publisher.pullOnce(), /PC and shared file queue/);
  const worker = createNodeRouter({ local: 'pc', queue, pcOrigins, cloud: ready(assert.fail), pc: ready(async task => {
    assert.equal(task.requirement, 'render');
    return { status: 'ok', value: 'private rendered text' };
  }) });
  assert.deepEqual(await worker.pullOnce(), [{ ticket, status: 'ok', reason: undefined }]);
  assert.deepEqual(await queue.list(), []);
});

test('shared pull parks gate results until an explicit retry and waits through offline checks', async t => {
  const queue = await fileQueue(t);
  const ticket = await queue.enqueue({ url, pcRequirement: 'local-sign-in' });
  let calls = 0;
  let active = false;
  const worker = createNodeRouter({ local: 'pc', queue, pcOrigins, pc: {
    ready: async () => active,
    run: async () => ++calls === 1 ? { status: 'action-required', reason: 'human-gate' } : { status: 'ok' }
  } });
  assert.equal((await worker.pullOnce())[0].reason, 'node-offline');
  active = true;
  assert.equal((await worker.pullOnce())[0].reason, 'human-gate');
  assert.deepEqual(await worker.pullOnce(), []);
  assert.equal(calls, 1);
  assert.equal((await worker.retry(ticket)).status, 'ok');
  assert.deepEqual(await queue.list(), []);
});

test('shared workers cannot claim a ticket concurrently and the PC revalidates the origin', async t => {
  const queue = await fileQueue(t);
  await queue.enqueue({ url, pcRequirement: 'local-sign-in' });
  let started;
  let finish;
  const entered = new Promise(resolve => { started = resolve; });
  const release = new Promise(resolve => { finish = resolve; });
  const worker = createNodeRouter({ local: 'pc', queue, pcOrigins, pc: ready(async () => {
    started();
    await release;
    return { status: 'ok' };
  }) });
  const first = worker.pullOnce();
  await entered;
  try {
    assert.deepEqual(await worker.pullOnce(), []);
  } finally {
    finish();
  }
  assert.equal((await first)[0].status, 'ok');
  await queue.enqueue({ url, pcRequirement: 'local-sign-in' });
  const restricted = createNodeRouter({ local: 'pc', queue, pc: ready(assert.fail) });
  assert.equal((await restricted.pullOnce())[0].reason, 'pc-route-not-approved');
});

test('PC polling processes pending work and stops on an abort signal', async t => {
  const queue = await fileQueue(t);
  const ticket = await queue.enqueue({ url, pcRequirement: 'local-sign-in' });
  const controller = new AbortController();
  const worker = createNodeRouter({ local: 'pc', queue, pcOrigins, pc: ready(async () => ({ status: 'ok' })) });
  const results = [];
  await worker.poll({ signal: controller.signal, intervalMs: 1, report: result => {
    results.push(result);
    controller.abort();
  } });
  assert.deepEqual(results, [{ ticket, status: 'ok', reason: undefined }]);
});
