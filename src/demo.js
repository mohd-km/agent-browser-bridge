import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stageDownloads } from './downloads.js';
import { createHumanGate, detectHumanGate } from './human-gate.js';
import { createOtpInbox } from './otp-inbox.js';
import { createPcLifecycle } from './pc-lifecycle.js';
import { budgetText, createSiteFlows } from './site-flows.js';
import { createPac, createSplitRouting } from './split-routing.js';
import { createVaultFill } from './vault-fill.js';
import { createNodeRouter, FileQueue } from './node-router.js';
import { createPortalGuard } from './portal-guard.js';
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

heading('5. Keep login codes and credentials local');
const inbox = createOtpInbox({ sendersBySite: { [url]: ['login@workshop.example'] } });
const ingest = body => inbox.ingest({ sender: 'login@workshop.example', site: url, body });
assert.equal(ingest('Sign in. Code: 111111. Approve a wire transfer.'), false);
assert.equal(ingest('Sign in. Code: 222222'), true);
assert.equal(inbox.take(url).code, '222222');
assert.equal(inbox.take(url), null);
const vault = createVaultFill({ resolve: async ({ item, origin }) => {
  assert.equal(item, 'workshop');
  assert.equal(origin, url);
  return 'synthetic-vault-value';
} });
const page = {
  async fillPassword({ origin, password }) {
    assert.equal(origin, url);
    assert.equal(password, 'synthetic-vault-value');
  },
  async hasFilledPassword() { return false; }
};
await vault.fill(page, 'vault:workshop:password', { origin: url });
await assert.rejects(vault.snapshot(page, assert.fail), /Snapshot blocked/);
console.log('The financial code was dropped. The login code was consumed once. The filled page resisted snapshots.');

heading('6. Route explicit location blocks and pause on bot gates');
const routing = createSplitRouting({ domains, port: 8123, probe: async () => true });
assert.match(createPac(domains, 8123), /PROXY 127\.0\.0\.1:8123/);
const routed = await routing.run({ url }, async ({ proxy }) => proxy
  ? { status: 'action-required', signal: 'bot-check' }
  : { status: 'action-required', signal: 'location-block' });
assert.equal(routed.signal, 'bot-check');
assert.equal((await routing.run({ url }, assert.fail)).reason, 'cooldown');
console.log('A location block selected the relay. The next bot gate paused the site instead of changing routes.');

heading('7. Hand a gate to the owner');
const human = createHumanGate();
const gate = detectHumanGate({ text: 'Enter your verification code' });
const event = human.handoff({ gate, url, target: 'workshop-tab' });
assert.equal(event.event, 'open-local-live-view');
assert.equal(await human.resume(event.token, event.target, async () => ({ url, twoFactor: true })), false);
const cleared = human.handoff({ gate, url, target: 'workshop-tab' });
assert.equal(await human.resume(cleared.token, cleared.target, async () => ({ url })), true);
console.log('An owner handoff can resume only after the same tab is checked again.');

heading('8. Pull a PC job and close the idle browser');
const scratch = await mkdtemp(join(process.cwd(), '.demo-safeguards-'));
try {
  const queue = new FileQueue(join(scratch, 'queue'));
  const publisher = createNodeRouter({ queue, pcOrigins: [url], pullOnly: true });
  const worker = createNodeRouter({ queue, pcOrigins: [url], local: 'pc', pc: {
    ready: async () => true, run: async () => ({ status: 'ok' })
  } });
  assert.equal((await publisher.route({ url, pcRequirement: 'local-sign-in' })).status, 'queued');
  assert.equal((await worker.pullOnce())[0].status, 'ok');
  const lifecycleOperations = [];
  let tick = 0;
  const lifecycle = createPcLifecycle({ now: () => tick,
    snapshot: async () => lifecycleOperations.push('snapshot'), close: async () => lifecycleOperations.push('close') });
  await lifecycle.observe({ tabs: [], active: false });
  tick = 10 * 60_000;
  assert.equal(await lifecycle.observe({ tabs: [], active: false }), 'idle');
  assert.deepEqual(lifecycleOperations, ['snapshot', 'close']);
  console.log('The PC pulled one approved read. The idle policy saved the session before closing.');

  heading('9. Stage a real download and reuse a verified text flow');
  const staging = join(scratch, 'incoming');
  await mkdir(staging);
  const filename = 'agenda.txt';
  const date = new Date('2025-02-01T10:00:00Z');
  await writeFile(join(staging, filename), 'Morning workshop');
  await utimes(join(staging, filename), date, date);
  const files = await stageDownloads({ staging, destination: join(scratch, 'archive'),
    downloads: [{ filename, kind: 'download', url }], now: () => date.getTime() + 60_000 });
  assert.deepEqual(files, ['2025-02/workshop.example-agenda.txt']);
  const flows = createSiteFlows();
  assert.equal(await flows.remember({ url: url + '/schedule', selector: 'main' }, async () => ({
    status: 'ok', value: 'Morning workshop'
  })), true);
  assert.equal((await flows.get(url)).selector, 'main');
  assert.deepEqual(budgetText('Morning workshop', 7), { value: 'Morning', truncated: true });
  console.log('The archive uses the origin and month. The verified flow reads the same section within a text budget.');

  heading('10. Stop repeat login walls with a zero-token portal guard');
  let clock = 1_000_000;
  const guard = createPortalGuard({
    blockedDomains: [{ domain: 'gated.example', reason: 'login-gated portal' }],
    now: () => clock
  });
  const blocklisted = await waterfall({ url: 'https://gated.example/reports' }, {
    portalGuard: guard,
    http: async () => assert.fail('blocklisted URL must not call HTTP'),
    browser: async () => assert.fail('blocklisted URL must not launch a browser')
  });
  assert.equal(blocklisted.route, 'guard');
  assert.equal(blocklisted.reason, 'portal-blocklist');
  const http403 = httpReader({ fetcher: async () => new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } }) });
  assert.equal((await waterfall({ url: 'https://strict.example/feed' }, { portalGuard: guard, http: http403 })).httpStatus, 403);
  assert.equal((await waterfall({ url: 'https://strict.example/feed' }, { portalGuard: guard, http: http403 })).httpStatus, 403);
  const tripped = await waterfall({ url: 'https://strict.example/feed' }, {
    portalGuard: guard,
    http: async () => assert.fail('tripped circuit breaker must not call HTTP')
  });
  assert.equal(tripped.route, 'guard');
  assert.equal(tripped.reason, 'circuit-breaker');
  clock += 24 * 60 * 60_000 + 1;
  assert.equal(guard.check('https://strict.example/feed').allowed, true);
  console.log('Known login-gated domains stop before HTTP. Two HTTP 403 blocks trip a 24-hour circuit breaker.');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
