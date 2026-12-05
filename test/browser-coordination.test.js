import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createBrowserBroker } from '../src/browser-broker.js';
import { createDomainAffinity } from '../src/domain-affinity.js';
import { createNodeRouter } from '../src/node-router.js';
import { cookieValueDigest, createSessionSync } from '../src/session-sync.js';
import { createSplitRouting, protectedPacFlag } from '../src/split-routing.js';
import { waterfall } from '../src/waterfall.js';

const origin = 'https://workshop.example';
const task = { url: origin + '/opening-hours' };
const success = { status: 'ok' };

test('protected cloud routing is present in PAC independently of relay health', async () => {
  const flag = protectedPacFlag(['workshop.example'], 8123);
  const pac = Buffer.from(flag.split(',')[1], 'base64').toString('utf8');
  const route = runInNewContext(pac + 'FindProxyForURL');
  assert.equal(route(task.url, 'workshop.example'), 'PROXY 127.0.0.1:8123');
  assert.equal(route('https://elsewhere.example', 'elsewhere.example'), 'DIRECT');
  assert.throws(() => protectedPacFlag(['workshop.example']), /relay port/);
  let ready = false;
  const policy = createSplitRouting({
    protectedDomains: ['workshop.example'], port: 8123, probe: async () => ready
  });
  assert.deepEqual(await policy.run(task, assert.fail), { status: 'unavailable', reason: 'relay-offline' });
  ready = true;
  const router = createNodeRouter({
    cloud: { ready: async () => true, run: async request => {
      assert.equal(request.proxy, 'http://127.0.0.1:8123');
      return { status: 'pc-required', reason: 'approved-local-network' };
    } },
    pc: { ready: assert.fail },
    pcOrigins: [origin]
  });
  const result = await policy.run(task, request => waterfall(request, {
    http: assert.fail, connector: assert.fail, browser: router.route
  }));
  assert.equal(result.node, 'cloud');
  assert.equal(result.status, 'pc-required');
  ready = false;
  assert.equal((await policy.run(task, assert.fail)).reason, 'relay-offline');
});

test('verified PC reads teach exact-host affinity for 30 days without extending the origin allowlist', async t => {
  const directory = await mkdtemp(join(process.cwd(), '.test-affinity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 100;
  const affinity = createDomainAffinity(directory, { now: () => now });
  const visits = [];
  const router = createNodeRouter({
    affinity, pcOrigins: [origin],
    cloud: { ready: async () => true, run: async request => {
      visits.push('cloud');
      return request.url === task.url ? { status: 'pc-required', reason: 'approved-local-network' } : success;
    } },
    pc: { ready: async () => true, run: async () => {
      visits.push('pc');
      return success;
    } }
  });
  assert.equal((await router.route(task)).node, 'pc');
  assert.equal(await createDomainAffinity(directory, { now: () => now }).get(task.url), 'pc');
  assert.equal(await affinity.get('https://sub.workshop.example/'), null);
  assert.equal((await router.route(task)).node, 'pc');
  assert.equal((await router.route({ url: 'https://workshop.example:8443/' })).node, 'cloud');
  now += 30 * 24 * 60 * 60 * 1000;
  assert.equal(await affinity.get(task.url), null);
  assert.equal((await router.route(task)).node, 'pc');
  assert.deepEqual(visits, ['cloud', 'pc', 'pc', 'cloud', 'cloud', 'pc']);
});

test('access gates do not teach affinity or switch nodes', async () => {
  const gate = { status: 'action-required', signal: 'bot-check' };
  const router = createNodeRouter({
    pcOrigins: [origin], affinity: { get: async () => null, record: assert.fail },
    cloud: { ready: async () => true, run: async () => gate },
    pc: { ready: assert.fail }
  });
  assert.deepEqual(await router.route(task), { ...gate, node: 'cloud' });
});

test('broker isolates agents and validates declarative macros before writing fields', async () => {
  const closed = [];
  let now = 0;
  const broker = createBrowserBroker({
    origins: [origin], now: () => now, leaseMs: 20,
    adapter: {
      openIsolated: async site => ({ site, fields: new Map() }),
      close: async page => closed.push(page),
      withOrigin: async (page, site, perform) => {
        assert.equal(page.site, site);
        return perform({
          fillField: async ({ selector, value }) => page.fields.set(selector, value),
          readText: async selector => page.fields.get(selector),
          waitForChecks: async (checks, timeout) => timeout === 3000 &&
            checks.every(({ selector, text }) => page.fields.get(selector) === text)
        });
      }
    }
  });
  assert.throws(() => broker.acquire('other', 'https://elsewhere.example'), /not approved/);
  const a = await broker.acquire('alpha', origin);
  const b = await broker.acquire('beta', origin);
  const fields = [{ type: 'text', selector: '#name', value: 'sample' }];
  const output = [{ name: 'name', selector: '#name' }];
  await assert.rejects(broker.run(a, 'beta', 'fillForm', fields), /another agent/);
  await assert.rejects(broker.run(a, 'alpha', 'fillForm', [...fields, { type: 'submit' }]), /macro failed/);
  assert.deepEqual(await broker.run(a, 'alpha', 'extractStructured', output), { name: null });
  assert.deepEqual(await broker.run(a, 'alpha', 'fillForm', fields), { filled: 1 });
  assert.deepEqual(await broker.run(b, 'beta', 'extractStructured', output), { name: null });
  assert.deepEqual(await broker.run(a, 'alpha', 'extractStructured', output), { name: 'sample' });
  assert.deepEqual(await broker.run(a, 'alpha', 'waitAndVerify', [{ selector: '#name', text: 'sample' }]),
    { verified: true });
  now = 10;
  assert.equal(broker.renew(a, 'alpha'), 30);
  now = 20;
  await assert.rejects(broker.run(b, 'beta', 'extractStructured', output), /expired/);
  assert.deepEqual(await broker.cleanup(), { closed: 1, failed: 0 });
  assert.equal(await broker.release(a, 'alpha'), true);
  assert.equal(closed.length, 2);
});

test('storage is opt-in on both nodes and newest snapshots replace the entire exact origin', () => {
  const key = randomBytes(32);
  const enabled = createSessionSync({ key, domains: [], storageOrigins: [origin] });
  const defaults = createSessionSync({ key, domains: [] });
  const record = (origin, items, updatedAt) => ({ storage: { origin, items }, updatedAt, node: 'pc' });
  const old = record(origin, [{ name: 'theme', value: 'old' }, { name: 'filter', value: 'synthetic' }], 1);
  const latest = record(origin, [{ name: 'theme', value: 'new' }], 2);
  const alien = record('https://sub.workshop.example', [{ name: 'key', value: 'sample' }], 3);
  const sealed = enabled.seal(enabled.merge([old, alien], [latest]));
  assert.deepEqual(enabled.storage(enabled.open(sealed)), [latest.storage]);
  assert.deepEqual(defaults.open(sealed), []);
  assert.deepEqual(defaults.open(defaults.seal([latest])), []);
  assert.deepEqual(enabled.live(enabled.open(sealed)), []);
  assert.deepEqual(enabled.storage(enabled.merge([latest], [record(origin, [], 3)])), [{ origin, items: [] }]);
});

test('cookie removals bind to the matching scoped value and cannot delete refreshed cookies', () => {
  const sync = createSessionSync({ key: randomBytes(32), domains: ['workshop.example', '*.workshop.example'] });
  const cookie = { name: 'visit', domain: 'workshop.example', path: '/' };
  const valueDigest = cookieValueDigest('synthetic');
  const old = { cookie: { ...cookie, value: 'synthetic' }, node: 'pc', updatedAt: 1 };
  const deletion = { cookie, deleted: true, valueDigest, node: 'cloud', updatedAt: 2 };
  assert.deepEqual(sync.ops([old], sync.open(sync.seal([deletion]))), {
    set: [], remove: [{ ...cookie, valueDigest }]
  });
  const refreshed = { ...old, cookie: { ...cookie, value: 'fresh' } };
  const domainDelete = { ...deletion, cookie: { ...cookie, domain: '.workshop.example' } };
  for (const [live, removal] of [[refreshed, deletion], [old, domainDelete], [old, { ...deletion, valueDigest: undefined }]]) {
    assert.deepEqual(sync.ops([live], [removal]), { set: [], remove: [] });
  }
  assert.deepEqual(sync.ops([{ ...old, updatedAt: 3 }], [deletion]), { set: [], remove: [] });
});
