import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { stageDownloads } from '../src/downloads.js';
import { createHumanGate, detectHumanGate } from '../src/human-gate.js';
import { createOtpInbox } from '../src/otp-inbox.js';
import { createCookieSnapshot, createPcLifecycle, pcChromeFlags, pcCookieParams } from '../src/pc-lifecycle.js';
import { createSessionSync } from '../src/session-sync.js';
import { budgetText, createSiteFlows, textBudget } from '../src/site-flows.js';
import { createPac, createScopedRelay, createSplitRouting, probeRelay, relayProbeMs, routeSignal, withRoutingState } from '../src/split-routing.js';
import { createVaultFill } from '../src/vault-fill.js';
import { httpReader, waterfall } from '../src/waterfall.js';

const site = 'https://workshop.example';
const sender = 'login@workshop.example';
const task = { url: site + '/schedule' };
const hour = 60 * 60_000;
const blocked = signal => ({ signal, status: 'action-required' });

async function scratch(t) {
  const path = await mkdtemp(join(process.cwd(), '.test-safeguards-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('login inbox keeps only normalized sender, code and exact site, with one-time consumption', () => {
  const inbox = createOtpInbox({ sendersBySite: { [site]: [sender] } });
  assert.equal(inbox.ingest({ sender: sender.toUpperCase(), body: 'Sign in. Code: 123456', site }), true);
  assert.equal(inbox.take('https://sub.workshop.example'), null);
  assert.deepEqual(inbox.take(site), { sender, code: '123456', site });
  assert.equal(inbox.take(site), null);
});

test('the financial firewall wins even for pinned senders and clear sign-in wording', () => {
  const inbox = createOtpInbox({ sendersBySite: { [site]: [sender, 'notices@riverbank.example'] } });
  for (const context of ['bank', 'credit card', 'wire', 'digital wallet', 'PAYMENT', 'purchase', 'checkout',
    'banking', '3-D-Secure', 'wire transfer', 'ＰＡＹＭＥＮＴ']) {
    assert.equal(inbox.ingest({ sender, body: 'Sign in. Code: 123456. Confirm ' + context, site }), false, context);
  }
  assert.equal(inbox.ingest({ sender: 'notices@riverbank.example', body: 'Sign in. Code: 123456', site }), false);
  assert.equal(inbox.take(site), null);
});

test('login inbox rejects untrusted, ambiguous and non-login messages', () => {
  const inbox = createOtpInbox({ sendersBySite: { [site]: [sender] } });
  assert.equal(inbox.ingest({ sender: 'untrusted@workshop.example', body: 'Sign in. Code: 111111', site }), false);
  assert.equal(inbox.ingest({ sender, body: 'Sign in. Code: 111111. Code: 222222', site }), false);
  assert.equal(inbox.ingest({ sender, body: 'Code: 111111', site }), false);
  assert.equal(inbox.ingest({ sender, body: 'Sign in. Code: 111111', site: 'invalid' }), false);
});

test('login inbox expires from receipt time and an older arrival cannot replace a newer code', () => {
  let now = hour;
  const inbox = createOtpInbox({ sendersBySite: { [site]: [sender] }, now: () => now });
  assert.equal(inbox.ingest({ sender, body: 'Log in. OTP is 222222', site }), true);
  assert.equal(inbox.ingest({ sender, body: 'Log in. OTP is 111111', site, receivedAt: now - 1 }), false);
  assert.equal(inbox.ingest({ sender, body: 'Log in. OTP is 111111', site, receivedAt: now + 1 }), false);
  now += 15 * 60_000;
  assert.equal(inbox.take(site), null);
  assert.equal(inbox.ingest({ sender, body: 'Log in. OTP is 111111', site, receivedAt: hour }), false);
});

test('vault resolves only opaque HTTPS references and emits no password in results', async () => {
  const synthetic = 'synthetic-vault-value';
  let fills = 0;
  let resolves = 0;
  const vault = createVaultFill({ resolve: async params => {
    resolves++;
    assert.deepEqual(params, { item: 'workshop', field: 'password', origin: site });
    return synthetic;
  } });
  const page = { hasFilledPassword: async () => false, async fillPassword(params) {
    fills++;
    assert.deepEqual(params, { origin: site, password: synthetic });
  } };
  await assert.rejects(vault.fill(page, synthetic, { origin: site }), /Invalid vault reference/);
  await assert.rejects(vault.fill(page, 'vault:workshop:password', { origin: 'http://workshop.example' }), /Vault fill failed/);
  assert.equal(resolves, 0);
  assert.equal(await vault.fill(page, 'vault:workshop:password', { origin: site }), undefined);
  assert.equal(fills, 1);
  await assert.rejects(vault.snapshot(page, assert.fail), /Snapshot blocked/);
});

test('vault redacts adapter errors and protects partial fills and externally filled passwords', async () => {
  const secret = 'synthetic-password-value';
  const page = { fillPassword: async () => { throw new Error(secret); }, hasFilledPassword: async () => false };
  const vault = createVaultFill({ resolve: async () => secret });
  await assert.rejects(vault.fill(page, 'vault:workshop:password', { origin: site }),
    error => error.message === 'Vault fill failed' && error.cause === undefined);
  await assert.rejects(vault.snapshot(page, assert.fail), /Snapshot blocked/);
  await assert.rejects(vault.snapshot({ hasFilledPassword: async () => true }, assert.fail), /Snapshot blocked/);
});

test('vault discards a snapshot when a password appears during the read', async () => {
  let filled = false;
  const vault = createVaultFill({ resolve: assert.fail });
  const page = { hasFilledPassword: async () => filled };
  assert.equal(await vault.snapshot(page, async () => 'safe'), 'safe');
  await assert.rejects(vault.snapshot(page, async () => {
    filled = true;
    return 'unsafe';
  }), /Snapshot blocked/);
});

test('PAC matches exact hostnames, normalizes browser host case, and validates inputs', () => {
  const script = createPac(['workshop.example', 'events.example'], 8123);
  const find = runInNewContext(script + 'FindProxyForURL');
  assert.equal(find('', 'WORKSHOP.example.'), 'PROXY 127.0.0.1:8123');
  assert.equal(find('', 'events.example'), 'PROXY 127.0.0.1:8123');
  for (const host of ['other.example', 'sub.workshop.example', 'workshop.example.other.example']) {
    assert.equal(find('', host), 'DIRECT');
  }
  assert.throws(() => createPac(['workshop.example/path'], 8123), /Invalid routing hostname/);
  assert.throws(() => createPac([], 65536), /Invalid relay port/);
});

test('600 ms relay probe checks a real loopback socket', async t => {
  assert.equal(relayProbeMs, 600);
  const server = createServer(socket => socket.end());
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address();
  assert.equal(await probeRelay(port), true);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probeRelay(port), false);
});

test('split routing switches only on the first explicit location block for an approved site', async () => {
  const policy = createSplitRouting({ domains: ['workshop.example'], port: 8123, probe: async () => true });
  const seen = [];
  const read = async request => {
    seen.push(request.proxy ?? 'direct');
    return request.proxy ? { status: 'ok' } : blocked('location-block');
  };
  assert.equal((await policy.run(task, read)).status, 'ok');
  await policy.run(task, read);
  await policy.run({ url: 'https://elsewhere.example/' }, read);
  assert.deepEqual(seen, ['direct', 'http://127.0.0.1:8123', 'http://127.0.0.1:8123', 'direct']);
});

test('split routing never routes around a bot or rate gate and uses a three-hour site cooldown', async () => {
  for (const signal of ['bot-check', 'rate-limit']) {
    let now = 0;
    const policy = createSplitRouting({ domains: ['workshop.example'], port: 8123, probe: assert.fail, now: () => now });
    assert.equal((await policy.run(task, async () => blocked(signal))).signal, signal);
    now = 3 * hour - 1;
    assert.equal((await policy.run({ ...task, accountId: 'other' }, assert.fail)).reason, 'cooldown');
    assert.equal((await policy.run({ url: 'https://elsewhere.example/' }, async () => ({ status: 'ok' }))).status, 'ok');
    now++;
    assert.equal((await policy.run(task, async () => ({ status: 'ok' }))).status, 'ok');
    assert.equal((await policy.run(task, async () => blocked('location-block'))).signal, 'location-block');
  }
});

test('checkpoint pauses are per account and double after a repeat', async () => {
  let now = 0;
  const policy = createSplitRouting({ now: () => now });
  const first = { ...task, accountId: 'first' };
  const ok = async () => ({ status: 'ok' });
  assert.equal((await policy.run(first, async () => blocked('account-checkpoint'))).signal, 'account-checkpoint');
  assert.equal((await policy.run({ ...task, accountId: 'second' }, ok)).status, 'ok');
  now = 12 * hour - 1;
  assert.equal((await policy.run(first, assert.fail)).reason, 'cooldown');
  now++;
  await policy.run(first, async () => blocked('account-checkpoint'));
  now += 24 * hour - 1;
  assert.equal((await policy.run(first, assert.fail)).reason, 'cooldown');
  now++;
  assert.equal((await policy.run(first, ok)).status, 'ok');
});

test('an offline relay cannot trigger a fallback on later contacts; routing state survives reopening', async t => {
  const path = await scratch(t);
  const run = (probe, read) => withRoutingState(path, task.url, state =>
    createSplitRouting({ state, domains: ['workshop.example'], port: 8123, probe }).run(task, read));
  assert.equal((await run(async () => false, async () => blocked('location-block'))).signal, 'location-block');
  assert.equal((await run(assert.fail, async () => blocked('location-block'))).signal, 'location-block');
  await run(assert.fail, async () => blocked('rate-limit'));
  assert.equal((await run(assert.fail, assert.fail)).reason, 'cooldown');
});

test('plain denials and HTTP 451 alone never count as a location block', async () => {
  assert.equal(routeSignal(403, 'Access denied'), null);
  assert.equal(routeSignal(451, 'Blocked'), null);
  const http = httpReader({ fetcher: async () => new Response('<body>Not available in your country</body>', {
    status: 403, headers: { 'content-type': 'text/html' }
  }) });
  assert.equal((await http(task)).signal, 'location-block');
});

test('PC lifecycle snapshots before closing once after ten idle minutes', async () => {
  let now = 0;
  const operations = [];
  const lifecycle = createPcLifecycle({ now: () => now,
    snapshot: async () => operations.push('snapshot'), close: async () => operations.push('close') });
  assert.ok(pcChromeFlags.includes('--renderer-process-limit=3'));
  assert.ok(pcChromeFlags.includes('--disk-cache-size=100000000'));
  await lifecycle.observe({ tabs: [], active: false });
  now = 10 * 60_000 - 1;
  assert.equal(await lifecycle.observe({ tabs: [], active: false }), null);
  now++;
  assert.deepEqual(await Promise.all([
    lifecycle.observe({ tabs: [], active: false }), lifecycle.stop('signal')
  ]), ['idle', 'idle']);
  assert.deepEqual(operations, ['snapshot', 'close']);
});

test('PC unchanged-tabs timer ignores ordering but resets when a target navigates', async () => {
  let now = 0;
  let closes = 0;
  const tabs = [{ id: 'a', url: site }, { id: 'b', url: task.url }];
  const lifecycle = createPcLifecycle({ now: () => now, close: async () => closes++ });
  await lifecycle.observe({ tabs, active: true });
  now = 29 * 60_000;
  tabs[1].url += '/changed';
  assert.equal(await lifecycle.observe({ tabs, active: true }), null);
  now += 30 * 60_000 - 1;
  assert.equal(await lifecycle.observe({ tabs: tabs.toReversed(), active: true }), null);
  now++;
  assert.equal(await lifecycle.observe({ tabs, active: true }), 'unchanged-tabs');
  assert.equal(closes, 1);
});

test('PC snapshot failure keeps the browser open and can be retried', async () => {
  let failures = 1;
  let closes = 0;
  const lifecycle = createPcLifecycle({ snapshot: async () => {
    if (failures-- > 0) throw new Error('disk write failed');
  }, close: async () => closes++ });
  await assert.rejects(lifecycle.stop('signal'), /disk write failed/);
  assert.equal(closes, 0);
  await lifecycle.stop('signal');
  assert.equal(closes, 1);
});

test('PC cookie snapshot encrypts only allowlisted session cookies and restores once', async t => {
  const path = join(await scratch(t), 'session.sealed');
  const sync = createSessionSync({ key: randomBytes(32), domains: ['workshop.example'] });
  const cookie = { name: 'view', value: 'synthetic-session-value', domain: 'workshop.example', path: '/', session: true };
  const restored = [];
  const snapshot = createCookieSnapshot({ path, sync, readCookies: async () => [
    cookie, { ...cookie, name: 'persistent', session: false, expires: 5e9 },
    { ...cookie, domain: 'unapproved.example' }
  ], writeCookies: async values => restored.push(...values) });
  await snapshot.save();
  assert.doesNotMatch(await readFile(path, 'utf8'), /synthetic-session-value|workshop\.example/);
  assert.equal(await snapshot.restore(), 1);
  assert.equal(restored[0].value, cookie.value);
  assert.equal(await snapshot.restore(), 0);
});

test('cookie restore keeps the encrypted file if import fails', async t => {
  const path = join(await scratch(t), 'session.sealed');
  const sync = createSessionSync({ key: randomBytes(32), domains: ['workshop.example'] });
  const snapshot = createCookieSnapshot({ path, sync, readCookies: async () => [
    { name: 'view', value: 'synthetic-session-value', domain: 'workshop.example', path: '/', session: true }
  ], writeCookies: async () => { throw new Error('import failed'); } });
  await snapshot.save();
  await assert.rejects(snapshot.restore(), /import failed/);
  assert.ok(await readFile(path, 'utf8'));
});

test('human gate classifies interactive CAPTCHA, two-factor and payment ahead of location policy', async () => {
  assert.equal(detectHumanGate({ captcha: true }), 'captcha');
  assert.equal(detectHumanGate({ text: 'Enter your verification code' }), 'two-factor');
  assert.equal(detectHumanGate({ twoFactor: true, payment: true }), 'payment');
  const http = httpReader({ fetcher: async () => new Response(
    '<body>Not available in your country. Verify you are human.</body>', { headers: { 'content-type': 'text/html' } }
  ) });
  const result = await waterfall(task, { http, browser: assert.fail });
  assert.equal(result.gate, 'captcha');
  assert.equal(result.signal, 'bot-check');
  assert.equal(result.value, undefined);
});

test('human handoff tokens are target-bound, one-shot and reveal only the origin', async () => {
  const human = createHumanGate();
  const event = human.handoff({ gate: 'two-factor', target: 'tab-a', url: site + '/check?opaque=sample' });
  assert.equal(event.event, 'open-local-live-view');
  assert.equal(event.origin, site);
  assert.doesNotMatch(JSON.stringify(event), /opaque|sample/);
  assert.equal(await human.resume(event.token, 'tab-b', assert.fail), false);
  assert.equal(await human.resume(event.token, 'tab-a', async () => ({ url: site })), true);
  assert.equal(await human.resume(event.token, 'tab-a', assert.fail), false);
});

test('human handoff rejects expiration, a different origin or a gate that still needs attention', async () => {
  let now = 0;
  const human = createHumanGate({ now: () => now });
  const start = () => human.handoff({ gate: 'payment', target: 'tab-a', url: site });
  assert.equal(await human.resume(start().token, 'tab-a', async () => ({ url: site, payment: true })), false);
  assert.equal(await human.resume(start().token, 'tab-a', async () => ({ url: 'https://other.example' })), false);
  const event = start();
  now = event.expiresAt;
  assert.equal(await human.resume(event.token, 'tab-a', assert.fail), false);
});

test('download staging waits for age and partials, skips diagnostics and uses verified origin', async t => {
  const root = await scratch(t);
  const staging = join(root, 'staging');
  const destination = join(root, 'archive');
  await mkdir(staging);
  const date = new Date('2025-02-01T10:00:00Z');
  const now = () => date.getTime() + 60_000;
  const names = ['agenda.pdf', 'waiting.pdf', 'waiting.pdf.part', 'recent.pdf', 'screenshot.png', 'worker.log', 'avatar.png'];
  for (const name of names) {
    const path = join(staging, name);
    await writeFile(path, name);
    await utimes(path, date, name === 'recent.pdf' ? new Date(now() - 1) : date);
  }
  const downloads = names.map(filename => ({ filename, url: site + '/files', kind: filename === 'avatar.png' ? 'capture' : 'download' }));
  assert.deepEqual(await stageDownloads({ staging, destination, downloads, now }), ['2025-02/workshop.example-agenda.pdf']);
  assert.deepEqual((await readdir(staging)).sort(), names.filter(name => name !== 'agenda.pdf').sort());
  assert.equal(await readFile(join(destination, '2025-02/workshop.example-agenda.pdf'), 'utf8'), 'agenda.pdf');
});

test('download staging avoids overwrite, traversal, symlinks and overlapping sweep duplication', async t => {
  const root = await scratch(t);
  const staging = join(root, 'staging');
  const destination = join(root, 'archive');
  await mkdir(staging);
  const date = new Date('2025-02-01T10:00:00Z');
  const now = () => date.getTime() + 60_000;
  const downloads = ['agenda.pdf', '../other.pdf', 'link.pdf'].map(filename => ({ filename, url: site, kind: 'download' }));
  const run = () => stageDownloads({ staging, destination, downloads, now });
  for (const contents of ['original', 'replacement']) {
    await writeFile(join(staging, 'agenda.pdf'), contents);
    await utimes(join(staging, 'agenda.pdf'), date, date);
    if (contents === 'original' && process.platform !== 'win32') {
      await symlink('agenda.pdf', join(staging, 'link.pdf'));
    }
    const results = (await Promise.all([run(), run()])).flat();
    assert.deepEqual(results, [contents === 'original'
      ? '2025-02/workshop.example-agenda.pdf' : '2025-02/workshop.example-agenda-2.pdf']);
  }
  assert.equal(await readFile(join(destination, '2025-02/workshop.example-agenda.pdf'), 'utf8'), 'original');
  assert.equal(await readFile(join(destination, '2025-02/workshop.example-agenda-2.pdf'), 'utf8'), 'replacement');
});

test('text budget rejects invalid bounds and avoids broken surrogate pairs', async () => {
  assert.throws(() => textBudget(0), /Invalid text budget/);
  assert.throws(() => textBudget(100001), /Invalid text budget/);
  assert.deepEqual(budgetText('a\u{1D11E}b', 2), { value: 'a', truncated: true });
  const result = await waterfall({ ...task, textLimit: 3 }, { http: async () => ({ status: 'ok', value: 'agenda' }) });
  assert.equal(result.value, 'age');
  assert.equal(result.truncated, true);
});

test('site flows cache only verified reads and isolate exact origins', async () => {
  const flows = createSiteFlows({ now: () => 400 });
  const input = { ...task, selector: 'main' };
  assert.equal(await flows.remember(input, async () => ({ status: 'ok', value: '   ' })), false);
  assert.equal(await flows.get(site), null);
  assert.equal(await flows.remember(input, async flow => {
    assert.deepEqual(input, flow);
    return { status: 'ok', value: 'Workshop programme' };
  }), true);
  assert.deepEqual(await flows.get(site), { ...input, verifiedAt: 400 });
  assert.equal(await flows.get('https://sub.workshop.example'), null);
  await assert.rejects(flows.remember({ url: site + '/?opaque=sample' }, assert.fail), /without parameters/);
});

test('scoped HTTP relay forwards only a read for the approved origin', async t => {
  const upstreamRequests = [];
  const upstream = createHttpServer((req, res) => {
    upstreamRequests.push(req.url);
    res.end('relay response');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const relay = await createScopedRelay(site.replace('https:', 'http:'), upstream.address().port);
  t.after(relay.close);
  const proxy = new URL(relay.url);
  const send = (method, url) => new Promise((resolve, reject) => {
    const req = request({ hostname: proxy.hostname, port: proxy.port, path: url, method, agent: false }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
  assert.equal(await send('GET', 'http://workshop.example/schedule'), 200);
  assert.equal(await send('POST', 'http://workshop.example/schedule'), 403);
  assert.equal(await send('GET', 'http://other.example/schedule'), 403);
  assert.equal(await send('GET', site + '/schedule'), 403);
  assert.deepEqual(upstreamRequests, ['http://workshop.example/schedule']);
});

test('scoped HTTPS relay rejects a CONNECT authority outside the selected origin', async t => {
  const upstream = createHttpServer();
  const authorities = [];
  upstream.on('connect', (req, socket) => {
    authorities.push(req.url);
    socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const relay = await createScopedRelay(site, upstream.address().port);
  t.after(relay.close);
  const send = async authority => {
    const port = Number(new URL(relay.url).port);
    const socket = createConnection({ port, host: '127.0.0.1' });
    await once(socket, 'connect');
    socket.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n');
    const [reply] = await once(socket, 'data');
    socket.destroy();
    return reply.toString();
  };
  assert.match(await send('other.example:443'), /403/);
  assert.match(await send('workshop.example:444'), /403/);
  assert.match(await send('workshop.example:443'), /200/);
  assert.deepEqual(authorities, ['workshop.example:443']);
});

test('PC restore keeps host-only non-Secure cookies usable on HTTP', () => {
  const base = { domain: 'workshop.example', secure: false, name: 'view', value: 'synthetic', expires: null, sameSite: null };
  assert.deepEqual(pcCookieParams(base), { url: 'http://workshop.example', secure: false, name: 'view', value: 'synthetic' });
  assert.equal(pcCookieParams({ ...base, secure: true }).url, 'https://workshop.example');
  assert.equal(pcCookieParams({ ...base, domain: '.workshop.example' }).domain, '.workshop.example');
});
