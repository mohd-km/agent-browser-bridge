import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createNodeRouter } from './node-router.js';
import { createSessionSync } from './session-sync.js';
import { TabManager } from './tab-manager.js';
import { httpReader, waterfall } from './waterfall.js';

const url = 'https://workshop.example';
const heading = title => console.log('\n' + title + '\n' + '-'.repeat(title.length));
console.log('Agent Browser Bridge | Offline workshop');
console.log('This demo uses in-memory browser adapters and synthetic sessions.');

heading('1. Pick the cheapest route');
const http = httpReader({ fetcher: async address => {
  const body = address.endsWith('/render') ? '<body><main></main><script src="/app.js"></script></body>' :
    address.endsWith('/api') ? '' : '<body><p>Workshop schedule</p></body>';
  return new Response(body, { headers: { 'content-type': 'text/html' } });
} });
for (const [path, expected] of [['/schedule', 'http'], ['/api', 'connector'], ['/render', 'browser']]) {
  const result = await waterfall({ url: url + path }, {
    http,
    connector: async ({ url }) => url.endsWith('/api') ? { status: 'ok', value: { talks: 3 } } : { status: 'unavailable' },
    browser: async () => ({ status: 'ok', value: 'Rendered workshop schedule' })
  });
  assert.equal(result.route, expected);
  console.log(path, result.attempts.map(attempt => attempt.route + ' (' + attempt.status + ')').join(' -> '));
}

heading('2. Exchange encrypted sessions in both directions');
const key = randomBytes(32);
const domains = ['workshop.example'];
const pc = createSessionSync({ key, domains });
const cloud = createSessionSync({ key, domains });
const record = (name, value, updatedAt, node) => ({
  cookie: { name, domain: 'workshop.example', path: '/', value }, updatedAt, node
});
const pcRecords = [record('view', 'synthetic-pc', 10, 'pc')];
const cloudRecords = [record('view', 'synthetic-cloud', 20, 'cloud'), record('theme', 'synthetic-theme', 21, 'cloud')];
const encrypted = pc.seal(pcRecords);
const merged = cloud.merge(cloudRecords, cloud.open(encrypted));
assert.equal(pc.open(cloud.seal(merged))[1].cookie.value, 'synthetic-cloud');
assert.ok(!encrypted.includes('synthetic-pc'));
console.log('PC -> Cloud -> PC. Two cookies merged. The newer cloud update won the conflict.');

heading('3. Isolate tabs by agent');
let now = 0;
const open = new Set(['user-tab']);
let nextTarget = 0;
const manager = new TabManager({ now: () => now, leaseMs: 10, adapter: {
  async openBackground() { const id = ++nextTarget; open.add(id); return id; },
  async close(target) { open.delete(target); }
} });
const [research, review] = await Promise.all([manager.acquire('research'), manager.acquire('review')]);
await assert.rejects(manager.use(research, 'review', async () => {}), /another agent/);
assert.notEqual(await manager.use(research, 'research', async target => target), await manager.use(review, 'review', async target => target));
now = 11;
assert.equal((await manager.cleanup()).closed, 2);
assert.deepEqual([...open], ['user-tab']);
console.log('Two background tabs opened. Cross-agent use was blocked. Expired tabs closed. The user tab stayed open.');

heading('4. Route approved work to the PC');
let online = false;
const pending = new Map();
const router = createNodeRouter({
  pcOrigins: [url],
  cloud: { ready: async () => true, run: async (_, mode) => {
    assert.equal(mode.headless, true);
    return { status: 'pc-required', reason: 'local-sign-in' };
  } },
  pc: { ready: async () => online, run: async (_, mode) => {
    assert.equal(mode.headless, false);
    return { status: 'ok', value: 'PC workshop view' };
  } },
  queue: {
    async enqueue(task) { pending.set('workshop-ticket', task); return 'workshop-ticket'; },
    async read(id) { return pending.get(id); },
    async complete(id) { pending.delete(id); }
  }
});
const queued = await router.route({ url, requirement: 'render' });
assert.equal(queued.status, 'queued');
online = true;
assert.equal((await router.retry(queued.ticket)).node, 'pc');
assert.equal(pending.size, 0);
console.log('Cloud requested a PC sign-in. PC was offline, so the read was queued. The retry completed on PC.');
