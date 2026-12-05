import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createSessionSync } from '../src/session-sync.js';

const key = randomBytes(32);
const domains = ['workshop.example'];
const fixture = (value, { updatedAt = 10, node = 'pc', deleted = false, ...attributes } = {}) => ({
  cookie: { name: 'visit', domain: 'workshop.example', path: '/', value, ...attributes }, updatedAt, node, deleted
});
const engine = (settings = {}) => createSessionSync({ key, domains, ...settings });

test('PC and cloud exchange records bidirectionally with authenticated encryption', () => {
  const pc = engine();
  const cloud = engine({ key: key.toString('base64') });
  const envelope = pc.seal([fixture('private-test-value')]);
  const next = cloud.merge(cloud.open(envelope), [fixture('cloud-update', { updatedAt: 20, node: 'cloud' })]);
  assert.equal(pc.open(cloud.seal(next))[0].cookie.value, 'cloud-update');
  assert.ok(!envelope.includes('private-test-value'));
  assert.notEqual(envelope, pc.seal([fixture('private-test-value')]));
});

test('rejects tampered encrypted content and the wrong key', () => {
  const pc = engine();
  const envelope = pc.seal([fixture('test-value')]);
  const tampered = JSON.parse(envelope);
  const data = Buffer.from(tampered.data, 'base64');
  data[0] ^= 0x80;
  tampered.data = data.toString('base64');
  assert.throws(() => pc.open(JSON.stringify(tampered)), /unauthenticated/);
  assert.throws(() => engine({ key: randomBytes(32) }).open(envelope), /unauthenticated/);
  assert.throws(() => engine({ key: 'short' }), /32-byte/);
});

test('domain rules apply on export and on import, including cookie scope', () => {
  const strict = engine();
  const permissive = engine({ domains: ['workshop.example', '*.workshop.example'] });
  const exact = fixture('host-only');
  const domain = fixture('including-subdomains', { domain: '.workshop.example', updatedAt: 15 });
  const sub = fixture('allowed-subdomain', { domain: 'app.workshop.example' });
  const alien = fixture('other-domain', { domain: 'badworkshop.example' });
  const partitioned = fixture('partitioned', { partitionKey: { topLevelSite: 'https://workshop.example' } });
  assert.deepEqual(strict.merge([exact, domain, sub, alien, partitioned]).map(record => record.cookie.value), ['host-only']);
  assert.deepEqual(strict.open(permissive.seal([domain, sub, alien])), []);
  assert.equal(permissive.merge([domain, sub, alien]).length, 2);
  assert.deepEqual(engine({ domains: ['*.workshop.example'] }).merge([exact, domain]), []);
});

test('timestamp conflicts converge across orderings and duplicate snapshots', () => {
  const sync = engine();
  const one = [fixture('pc-tie')];
  const two = [fixture('cloud-tie', { node: 'cloud' })];
  const three = [fixture('older-record', { updatedAt: 1 })];
  const result = sync.merge(one, two, three, one);
  assert.equal(result[0].cookie.value, 'pc-tie');
  assert.deepEqual(result, sync.merge(three, one, two));
});

test('deletion wins a tie and an expired record does not resurrect older state', () => {
  const sync = engine();
  const old = fixture('old-value');
  const deleted = fixture(undefined, { deleted: true });
  assert.deepEqual(sync.live(sync.merge([deleted], [old])), []);
  assert.ok(!('value' in sync.merge([old], [deleted])[0].cookie));
  const expired = fixture('expired-value', { updatedAt: 11, expires: 5 });
  assert.deepEqual(sync.live(sync.merge([expired], [old]), 6000), []);
  assert.equal(sync.live(sync.merge([expired], [old]), 4000)[0].value, 'expired-value');
});

test('log events contain counts and no secret-bearing input or parser errors', () => {
  const logs = [];
  const sync = engine({ log: entry => logs.push(entry) });
  const envelope = sync.seal([fixture('test-credential', { name: 'test-token-label' })]);
  sync.open(envelope);
  assert.throws(() => sync.open('test-broken-input'), /unauthenticated/);
  assert.deepEqual(logs, [
    { event: 'session-sealed', count: 1, details: '[redacted]' },
    { event: 'session-opened', count: 1, details: '[redacted]' },
    { event: 'session-rejected', count: 0, details: '[redacted]' }
  ]);
});
